import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SelfHostedConfig } from "../src/config.ts";
import { buildAmalgativeHeaders, buildInvite, buildPlanroomInvite, buildSignInMail } from "../src/mail.ts";
import { startSelfHostedServer } from "../src/server.ts";

async function fakeSmtpRelay() {
  const got: Array<{ to: string[]; data: string }> = [];
  const srv = createServer((sock) => {
    let inData = false;
    let buf = "";
    let msg = { to: [] as string[], data: "" };
    sock.write("220 mail-int ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            got.push(msg);
            msg = { to: [], data: "" };
            sock.write("250 OK\r\n");
          } else {
            msg.data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO")) sock.write("250-mail-int\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 mail-int\r\n");
        else if (up.startsWith("MAIL FROM:")) sock.write("250 OK\r\n");
        else if (up.startsWith("RCPT TO:")) {
          msg.to.push(line.slice(8).trim());
          sock.write("250 OK\r\n");
        } else if (up === "DATA") {
          inData = true;
          sock.write("354 go\r\n");
        } else if (up === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else {
          sock.write("250 OK\r\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };
  return { url: `smtp://127.0.0.1:${addr.port}`, got, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function baseConfig(dataDir: string): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: "mail-int-admin",
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_mail_int",
    hostCode: "host-code-123",
    publicUrl: "https://collab.firm.example",
  };
}

test("buildAmalgativeHeaders sanitizes CRLF and invite builders emit X-Amalgative-* headers", () => {
  const hdrs = buildAmalgativeHeaders({
    kind: "sign_request",
    serverUrl: "https://collab.firm.example///",
    openUri: "amalgative://open?kind=sign_request&id=sr_1\r\nBcc: evil@attacker.test",
    resourceId: "sr_1\nX-Injected: 1",
  });
  assert.equal(hdrs["X-Amalgative-Kind"], "sign_request");
  assert.equal(hdrs["X-Amalgative-Server"], "https://collab.firm.example");
  assert.ok(!hdrs["X-Amalgative-Open-Uri"]!.includes("\r") && !hdrs["X-Amalgative-Open-Uri"]!.includes("\n"));
  assert.ok(!hdrs["X-Amalgative-Resource-Id"]!.includes("\n"));

  const otp = buildSignInMail({ code: "123456", expiresMinutes: 10, serverUrl: "https://collab.firm.example" });
  assert.equal(otp.headers?.["X-Amalgative-Kind"], "otp");

  const huddle = buildInvite({
    title: "Permit Set Review",
    hostName: "Alice",
    code: "ABCD-EFGH",
    hasPassword: false,
    publicUrl: "https://collab.firm.example",
  });
  assert.equal(huddle.ok, true);
  assert.equal(huddle.mail.headers?.["X-Amalgative-Kind"], "huddle");
  assert.ok(huddle.mail.headers?.["X-Amalgative-Open-Uri"]?.startsWith("amalgative://open?"));

  const pr = buildPlanroomInvite({
    title: "Tower B",
    hostName: "Alice",
    code: "WXYZ-1234",
    hasPassword: false,
    publicUrl: "https://collab.firm.example",
  });
  assert.equal(pr.ok, true);
  assert.equal(pr.mail.headers?.["X-Amalgative-Kind"], "planroom");
});

test("mail-share chunked upload, download, /me/spaces, /caldav/, and /carddav/ work end to end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-mail-int-"));
  const server = await startSelfHostedServer(baseConfig(dir));
  const base = server.url.replace(/^ws/, "http");
  const adminHdr = { authorization: "Bearer mail-int-admin", "content-type": "application/json" };

  try {
    // Seed a member for CardDAV
    const memRes = await fetch(`${base}/admin/members`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ id: "alice@firm.example", role: "editor" }),
    });
    assert.ok(memRes.status < 300, `seed member failed: ${memRes.status}`);

    // Chunked mail-share upload
    const payload = Buffer.from("%PDF-1.4\nhello amalgative mail offload\n", "utf8");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const initRes = await fetch(`${base}/uploads`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({
        target: "mail-share",
        name: "Drawing Set.pdf",
        contentType: "application/pdf",
        totalBytes: payload.byteLength,
        sha256,
      }),
    });
    assert.equal(initRes.status, 201);
    const initJson = (await initRes.json()) as { uploadId: string };

    const patchRes = await fetch(`${base}/uploads/${initJson.uploadId}`, {
      method: "PATCH",
      headers: {
        authorization: "Bearer mail-int-admin",
        "x-upload-offset": "0",
        "content-type": "application/octet-stream",
      },
      body: payload,
    });
    assert.equal(patchRes.status, 200);

    const commitRes = await fetch(`${base}/uploads/${initJson.uploadId}/commit`, {
      method: "POST",
      headers: { authorization: "Bearer mail-int-admin" },
    });
    assert.equal(commitRes.status, 201);
    const share = (await commitRes.json()) as { shareId: string; downloadUrl: string; sha256: string };
    assert.match(share.shareId, /^ms_[a-f0-9]{20}$/);
    assert.equal(share.sha256, sha256);

    const dlRes = await fetch(`${base}/mail-shares/${share.shareId}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(Buffer.from(await dlRes.arrayBuffer()).toString("utf8"), payload.toString("utf8"));

    // Admin mail-share listing & revocation
    const adminSharesRes = await fetch(`${base}/admin/mail-shares`, { headers: adminHdr });
    assert.equal(adminSharesRes.status, 200);
    const adminShares = (await adminSharesRes.json()) as { shares: Array<{ shareId: string; name: string; sizeBytes: number }> };
    assert.ok(adminShares.shares.some((s) => s.shareId === share.shareId && s.name === "Drawing Set.pdf"));

    const revokeRes = await fetch(`${base}/admin/mail-shares/${share.shareId}`, { method: "DELETE", headers: adminHdr });
    assert.equal(revokeRes.status, 200);
    const dlAfterRevoke = await fetch(`${base}/mail-shares/${share.shareId}`);
    assert.equal(dlAfterRevoke.status, 404);
    const revokeAgain = await fetch(`${base}/admin/mail-shares/${share.shareId}`, { method: "DELETE", headers: adminHdr });
    assert.equal(revokeAgain.status, 404);
    assert.equal(((await revokeAgain.json()) as { error?: string }).error, "mail share not found");

    // /me/spaces returns planrooms, draftSpaces, AND flat spaces array (Sequence v0.9.40 compatibility)
    const spacesRes = await fetch(`${base}/me/spaces`, {
      headers: { authorization: "Bearer mail-int-admin" },
    });
    assert.equal(spacesRes.status, 200);
    const spaces = (await spacesRes.json()) as { planrooms: unknown[]; draftSpaces: unknown[]; spaces: unknown[] };
    assert.ok(Array.isArray(spaces.planrooms));
    assert.ok(Array.isArray(spaces.draftSpaces));
    assert.ok(Array.isArray(spaces.spaces));

    // /caldav/ OPTIONS + PROPFIND + REPORT
    const calOpt = await fetch(`${base}/caldav/team/`, { method: "OPTIONS" });
    assert.equal(calOpt.status, 204);
    assert.ok(calOpt.headers.get("dav")?.includes("calendar-access"));

    const calProp = await fetch(`${base}/caldav/team/`, {
      method: "PROPFIND",
      headers: { authorization: "Bearer mail-int-admin", depth: "1" },
    });
    assert.equal(calProp.status, 207);
    const calXml = await calProp.text();
    assert.ok(calXml.includes("Amalgative Team Calendar"));

    const calRep = await fetch(`${base}/caldav/team/`, {
      method: "REPORT",
      headers: { authorization: "Bearer mail-int-admin" },
    });
    assert.equal(calRep.status, 207);

    // /carddav/ OPTIONS + PROPFIND + REPORT (includes seeded alice@firm.example)
    const cardOpt = await fetch(`${base}/carddav/directory/`, { method: "OPTIONS" });
    assert.equal(cardOpt.status, 204);
    assert.ok(cardOpt.headers.get("dav")?.includes("addressbook"));

    const cardRep = await fetch(`${base}/carddav/directory/`, {
      method: "REPORT",
      headers: { authorization: "Bearer mail-int-admin" },
    });
    assert.equal(cardRep.status, 207);
    const cardXml = await cardRep.text();
    assert.ok(cardXml.includes("BEGIN:VCARD"));
    assert.ok(cardXml.includes("alice@firm.example"));
    assert.ok(cardXml.includes("<D:sync-token>"));

    // Reject unauthenticated mail-share upload
    const unauthShare = await fetch(`${base}/uploads`, {
      method: "POST",
      headers: { authorization: "Bearer bogus-ticket", "content-type": "application/json" },
      body: JSON.stringify({
        target: "mail-share",
        name: "nope.pdf",
        contentType: "application/pdf",
        totalBytes: payload.byteLength,
        sha256,
      }),
    });
    assert.equal(unauthShare.status, 401);

    // /info advertises mailIntegration
    const info = (await (await fetch(`${base}/info`)).json()) as {
      mailIntegration?: { enabled: boolean; caldavPath: string; carddavPath: string; spacesPath: string; mailShares: boolean };
    };
    assert.equal(info.mailIntegration?.enabled, true);
    assert.equal(info.mailIntegration?.caldavPath, "/caldav/team/");
    assert.equal(info.mailIntegration?.carddavPath, "/carddav/directory/");
    assert.equal(info.mailIntegration?.spacesPath, "/me/spaces");
    assert.equal(info.mailIntegration?.mailShares, true);

    // Full RFC 6764 .well-known discovery chain for CalDAV & CardDAV
    const wkCal = await fetch(`${base}/.well-known/caldav`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "0" } });
    assert.equal(wkCal.status, 207);
    assert.ok((await wkCal.text()).includes("/caldav/principal/"));
    const pCal = await fetch(`${base}/caldav/principal/`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "0" } });
    assert.equal(pCal.status, 207);
    assert.ok((await pCal.text()).includes("/caldav/"));
    const hCal = await fetch(`${base}/caldav/`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "1" } });
    assert.equal(hCal.status, 207);
    const hCalXml = await hCal.text();
    assert.ok(hCalXml.includes("/caldav/team/"));
    assert.ok(hCalXml.includes("current-user-privilege-set"));
    assert.ok(hCalXml.includes("<D:sync-token>"));

    const wkCard = await fetch(`${base}/.well-known/carddav`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "0" } });
    assert.equal(wkCard.status, 207);
    assert.ok((await wkCard.text()).includes("/carddav/principal/"));
    const pCard = await fetch(`${base}/carddav/principal/`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "0" } });
    assert.equal(pCard.status, 207);
    assert.ok((await pCard.text()).includes("/carddav/"));
    const hCard = await fetch(`${base}/carddav/`, { method: "PROPFIND", headers: { authorization: "Bearer mail-int-admin", depth: "1" } });
    assert.equal(hCard.status, 207);
    assert.ok((await hCard.text()).includes("/carddav/directory/"));

    // /open/resource supports sign_request and mail_thread
    const openSign = await (await fetch(`${base}/open/resource?kind=sign_request&id=sr_123`)).text();
    assert.match(openSign, /amalgative-redline:\/\/sign\?/);
    const openMail = await (await fetch(`${base}/open/resource?kind=mail_thread&id=msg-456`)).text();
    assert.match(openMail, /amalgative-mail:\/\/open\?/);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Sequence schedule milestones & deadlines export to /caldav/team/ VEVENTs with Basic __bearer__ auth", async () => {
  const { SqliteStore } = await import("@amalgative/storage");
  const dir = mkdtempSync(join(tmpdir(), "amed-mail-seq-cal-"));
  const dbPath = join(dir, "rooms.db");
  const store = new SqliteStore(dbPath);
  await store.saveSnapshot("proj-alpha/sched1", {
    room: "proj-alpha/sched1",
    clock: 1,
    markups: {},
    layers: {},
    sheet: {
      "sheet-main": {
        rows: [
          { kind: "row", sheetId: "sheet-main", rowId: "r1", parentId: null, order: "a", ts: 1, author: "alice" },
          { kind: "row", sheetId: "sheet-main", rowId: "r2", parentId: null, order: "b", ts: 1, author: "alice" },
        ],
        columns: [
          { kind: "column", sheetId: "sheet-main", columnId: "c-name", value: { name: "Task Name", system: "name" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-start", value: { name: "Start", system: "start" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-finish", value: { name: "Finish", system: "finish" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-dur", value: { name: "Duration", system: "duration" }, ts: 1, author: "alice" },
        ],
        cells: [
          { kind: "cell", sheetId: "sheet-main", rowId: "r1", columnId: "c-name", value: "Permit Submittal", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r1", columnId: "c-start", value: "2026-12-30", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r1", columnId: "c-finish", value: "2026-12-30", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r1", columnId: "c-dur", value: 0, ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r2", columnId: "c-name", value: "Foundation Pour", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r2", columnId: "c-start", value: "2027-01-05", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r2", columnId: "c-finish", value: "2027-01-08", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r2", columnId: "c-dur", value: 3, ts: 1, author: "alice" },
        ],
        derivedColumnIds: [],
      },
    },
  });
  await store.close();

  const smtp = await fakeSmtpRelay();
  const server = await startSelfHostedServer({
    ...baseConfig(dir),
    smtpUrl: smtp.url,
    mailFrom: "Amalgative <noreply@firm.example>",
    authMode: "optional",
    authEmail: true,
  });
  const base = server.url.replace(/^ws/, "http");
  try {
    const start = (await (
      await fetch(`${base}/auth/email/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "pm@firm.example" }),
      })
    ).json()) as { challengeId: string };
    const mail = [...smtp.got].reverse().find((m) => m.to.some((t) => t.includes("pm@firm.example")));
    assert.ok(mail);
    const code = /Your Amalgative sign-in code is:\s*(\d{6})/.exec(mail.data)![1]!;
    const { token } = (await (
      await fetch(`${base}/auth/email/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId: start.challengeId, email: "pm@firm.example", code }),
      })
    ).json()) as { token: string };

    // Match lamb-mail dav_sync.rs Basic "__bearer__:<token>" encoding
    const basicAuth = `Basic ${Buffer.from(`__bearer__:${token}`).toString("base64")}`;
    const rep = await fetch(`${base}/caldav/team/`, {
      method: "REPORT",
      headers: { authorization: basicAuth },
    });
    assert.equal(rep.status, 207);
    const xml = await rep.text();
    assert.ok(xml.includes("BEGIN:VEVENT"));
    assert.ok(xml.includes("SUMMARY:Milestone: Permit Submittal"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20261230"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20261231"));
    assert.ok(xml.includes("SUMMARY:Schedule: Foundation Pour"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270105"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270109"));
    assert.ok(xml.includes("amalgative-seq-"));
  } finally {
    await server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A5-synced Sequence sheets with empty derived start/finish emit CalDAV VEVENTs from authored date columns", async () => {
  const { SqliteStore } = await import("@amalgative/storage");
  const dir = mkdtempSync(join(tmpdir(), "amed-mail-seq-a5-cal-"));
  const dbPath = join(dir, "rooms.db");
  const store = new SqliteStore(dbPath);
  await store.saveSnapshot("proj-a5/sched1", {
    room: "proj-a5/sched1",
    clock: 1,
    markups: {},
    layers: {},
    sheet: {
      "sheet-main": {
        rows: [
          { kind: "row", sheetId: "sheet-main", rowId: "r-dead", parentId: null, order: "a", ts: 1, author: "alice" },
          { kind: "row", sheetId: "sheet-main", rowId: "r-cons", parentId: null, order: "b", ts: 1, author: "alice" },
          { kind: "row", sheetId: "sheet-main", rowId: "r-act", parentId: null, order: "c", ts: 1, author: "alice" },
          { kind: "row", sheetId: "sheet-main", rowId: "r-base", parentId: null, order: "d", ts: 1, author: "alice" },
          { kind: "row", sheetId: "sheet-main", rowId: "r-cust", parentId: null, order: "e", ts: 1, author: "alice" },
        ],
        columns: [
          { kind: "column", sheetId: "sheet-main", columnId: "c-name", value: { name: "Task Name", system: "name" }, ts: 1, author: "alice" },
          // Empty derived columns placed FIRST — must never shadow authored columns below
          { kind: "column", sheetId: "sheet-main", columnId: "c-start", value: { name: "Start", system: "start" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-finish", value: { name: "Finish", system: "finish" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-deadline", value: { name: "Deadline", system: "deadline" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-constraint", value: { name: "Constraint Date", system: "constraintDate" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-act-start", value: { name: "Actual Start", system: "actualStart" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-act-finish", value: { name: "Actual Finish", system: "actualFinish" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-base-start", value: { name: "Baseline Start", system: "baselineStart" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-base-finish", value: { name: "Baseline Finish", system: "baselineFinish" }, ts: 1, author: "alice" },
          { kind: "column", sheetId: "sheet-main", columnId: "c-custom", value: { name: "Inspection Date", type: "date" }, ts: 1, author: "alice" },
        ],
        cells: [
          { kind: "cell", sheetId: "sheet-main", rowId: "r-dead", columnId: "c-name", value: "Deadline Task", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-dead", columnId: "c-deadline", value: "2027-02-10", ts: 1, author: "alice" },

          { kind: "cell", sheetId: "sheet-main", rowId: "r-cons", columnId: "c-name", value: "Constraint Task", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-cons", columnId: "c-constraint", value: "2027-02-14", ts: 1, author: "alice" },

          { kind: "cell", sheetId: "sheet-main", rowId: "r-act", columnId: "c-name", value: "Actual Pour", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-act", columnId: "c-act-start", value: "2027-03-01", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-act", columnId: "c-act-finish", value: "2027-03-04", ts: 1, author: "alice" },

          { kind: "cell", sheetId: "sheet-main", rowId: "r-base", columnId: "c-name", value: "Baseline Framing", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-base", columnId: "c-base-start", value: "2027-04-10", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-base", columnId: "c-base-finish", value: "2027-04-15", ts: 1, author: "alice" },

          { kind: "cell", sheetId: "sheet-main", rowId: "r-cust", columnId: "c-name", value: "City Inspection", ts: 1, author: "alice" },
          { kind: "cell", sheetId: "sheet-main", rowId: "r-cust", columnId: "c-custom", value: "2027-05-02", ts: 1, author: "alice" },
        ],
        derivedColumnIds: ["c-start", "c-finish"],
      },
    },
  });
  await store.close();

  const server = await startSelfHostedServer(baseConfig(dir));
  const base = server.url.replace(/^ws/, "http");
  try {
    const rep = await fetch(`${base}/caldav/team/`, {
      method: "REPORT",
      headers: { authorization: "Bearer mail-int-admin" },
    });
    assert.equal(rep.status, 207);
    const xml = await rep.text();

    assert.ok(xml.includes("SUMMARY:Milestone: Deadline Task"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270210"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270211"));

    assert.ok(xml.includes("SUMMARY:Milestone: Constraint Task"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270214"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270215"));

    assert.ok(xml.includes("SUMMARY:Schedule: Actual Pour"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270301"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270305"));

    assert.ok(xml.includes("SUMMARY:Schedule: Baseline Framing"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270410"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270416"));

    assert.ok(xml.includes("SUMMARY:Milestone: City Inspection"));
    assert.ok(xml.includes("DTSTART;VALUE=DATE:20270502"));
    assert.ok(xml.includes("DTEND;VALUE=DATE:20270503"));
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-authenticated Mail flows: /me/spaces isolation, PlanRoom/DraftSpace uploads, optional documentSha256, and X-Amalgative-* SMTP headers", async () => {
  const smtp = await fakeSmtpRelay();
  const dir = mkdtempSync(join(tmpdir(), "amed-mail-sess-"));
  const server = await startSelfHostedServer(
    {
      ...baseConfig(dir),
      smtpUrl: smtp.url,
      mailFrom: "Amalgative <noreply@firm.example>",
      authMode: "optional",
      authEmail: true,
    },
    {
      extraDirectoryMembers: async () => [{ id: "scim-user@firm.example", role: "editor", handle: "SCIM User" }],
    },
  );
  const base = server.url.replace(/^ws/, "http");
  const adminHdr = { authorization: "Bearer mail-int-admin", "content-type": "application/json" };

  async function loginOtp(email: string): Promise<string> {
    const start = (await (
      await fetch(`${base}/auth/email/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      })
    ).json()) as { challengeId: string };
    const mail = [...smtp.got].reverse().find((m) => m.to.some((t) => t.toLowerCase().includes(email.toLowerCase())));
    assert.ok(mail, `OTP mail not delivered to ${email}`);
    const codeMatch = /Your Amalgative sign-in code is:\s*(\d{6})/.exec(mail.data);
    assert.ok(codeMatch, `6-digit OTP code missing in mail: ${mail.data}`);
    const ver = (await (
      await fetch(`${base}/auth/email/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId: start.challengeId, email, code: codeMatch[1] }),
      })
    ).json()) as { token: string };
    assert.ok(ver.token.startsWith("ams_"));
    return ver.token;
  }

  try {
    const hostTok = await loginOtp("host@firm.example");
    const outsiderTok = await loginOtp("outsider@firm.example");

    // Create private invite-only Plan Room and Draft Space owned by host@firm.example
    const prCreate = await fetch(`${base}/planrooms`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ title: "Private PR", identity: "host@firm.example", mode: "invite" }),
    });
    assert.equal(prCreate.status, 201);
    const prRes = (await prCreate.json()) as { planroomId: string };
    const dsCreate = await fetch(`${base}/draft-spaces`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ title: "Private DS", identity: "host@firm.example", mode: "invite" }),
    });
    assert.equal(dsCreate.status, 201);
    const dsRes = (await dsCreate.json()) as { spaceId: string };

    // /me/spaces shows private spaces to host, hides them from outsider
    const hostSpaces = (await (await fetch(`${base}/me/spaces`, { headers: { authorization: `Bearer ${hostTok}` } })).json()) as {
      planrooms: Array<{ id: string; role: string }>;
      draftSpaces: Array<{ id: string; role: string }>;
    };
    assert.equal(hostSpaces.planrooms.find((x) => x.id === prRes.planroomId)?.role, "owner");
    assert.equal(hostSpaces.draftSpaces.find((x) => x.id === dsRes.spaceId)?.role, "owner");

    const outSpaces = (await (await fetch(`${base}/me/spaces`, { headers: { authorization: `Bearer ${outsiderTok}` } })).json()) as {
      planrooms: Array<{ id: string }>;
      draftSpaces: Array<{ id: string }>;
    };
    assert.equal(outSpaces.planrooms.length, 0);
    assert.equal(outSpaces.draftSpaces.length, 0);

    // Session-authenticated PUT to Plan Room & Draft Space: host succeeds, outsider gets 403
    const pdf = Buffer.from("%PDF-1.4\nmail attachment save\n", "utf8");
    const pdfSha = createHash("sha256").update(pdf).digest("hex");
    const prUpHost = await fetch(`${base}/planrooms/${prRes.planroomId}/files?name=mail.pdf&sha256=${pdfSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${hostTok}`, "content-type": "application/pdf" },
      body: pdf,
    });
    assert.equal(prUpHost.status, 201);
    const prUpOut = await fetch(`${base}/planrooms/${prRes.planroomId}/files?name=evil.pdf&sha256=${pdfSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${outsiderTok}`, "content-type": "application/pdf" },
      body: pdf,
    });
    assert.equal(prUpOut.status, 403);

    const dsUpHost = await fetch(`${base}/draft-spaces/${dsRes.spaceId}/assets?name=xref.dxf&sha256=${pdfSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${hostTok}`, "content-type": "application/dxf" },
      body: pdf,
    });
    assert.equal(dsUpHost.status, 201);
    const dsUpOut = await fetch(`${base}/draft-spaces/${dsRes.spaceId}/assets?name=evil.dxf&sha256=${pdfSha}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${outsiderTok}`, "content-type": "application/dxf" },
      body: pdf,
    });
    assert.equal(dsUpOut.status, 403);

    // POST /sign-requests without documentSha256 succeeds and emits X-Amalgative-* SMTP headers
    const sr = await fetch(`${base}/sign-requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${hostTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Mail Envelope",
        documentName: "approval.pdf",
        createdBy: "host@firm.example",
        signers: [{ name: "Alice", email: "alice@firm.example", role: "signer" }],
        sendInvites: true,
      }),
    });
    assert.equal(sr.status, 201);
    const inviteMail = [...smtp.got].reverse().find((m) => m.to.some((t) => t.includes("alice@firm.example")));
    assert.ok(inviteMail);
    assert.match(inviteMail.data, /X-Amalgative-Kind:\s*sign_request/i);
    assert.match(inviteMail.data, /X-Amalgative-Open-Uri:\s*amalgative:\/\/open\?/i);

    // extraDirectoryMembers merges SCIM-backed contacts into CardDAV
    const cardRep = await (await fetch(`${base}/carddav/directory/`, {
      method: "REPORT",
      headers: { authorization: `Bearer ${hostTok}` },
    })).text();
    assert.ok(cardRep.includes("scim-user@firm.example"));
    assert.ok(cardRep.includes("FN:SCIM User"));
  } finally {
    await server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
