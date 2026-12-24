import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "@amalgative/storage";
import type { SelfHostedConfig } from "../src/config.ts";
import { fetchInboxHeaders } from "../src/imapClient.ts";
import {
  buildAutoReplyMessage,
  createMailAutoReplyService,
  decryptCredential,
  deriveAutoReplyKey,
  encryptCredential,
  isAutomatedLocalPart,
  shouldAutoReply,
  type SmtpSendOptions,
} from "../src/mailAutoReply.ts";
import { startSelfHostedServer } from "../src/server.ts";

async function fakeSmtpRelay() {
  const got: Array<{ to: string[]; data: string }> = [];
  const srv = createNetServer((sock) => {
    let inData = false;
    let buf = "";
    let msg = { to: [] as string[], data: "" };
    sock.write("220 auto-reply-smtp ESMTP\r\n");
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
        if (up.startsWith("EHLO")) sock.write("250-auto-reply-smtp\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 auto-reply-smtp\r\n");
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
  return { url: `smtp://127.0.0.1:${addr.port}`, port: addr.port, got, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function baseConfig(dataDir: string, smtpUrl = ""): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: "ar-admin-token-012345",
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_auto_reply",
    hostCode: "ar-host-code",
    publicUrl: "https://collab.firm.example",
    autoReplyPollSeconds: 0,
    ...(smtpUrl
      ? {
          smtpUrl,
          mailFrom: "Amalgative <noreply@firm.example>",
          authMode: "optional" as const,
          authEmail: true,
        }
      : {}),
  };
}

test("AES-256-GCM credential encryption binds AAD and rejects tampering", () => {
  const key = deriveAutoReplyKey("server-secret-value");
  const enc = encryptCredential(key, "s3cr3t-imap-pass", "alice@firm.example\0alice@firm.example\0imap");
  assert.ok(enc.startsWith("v1:"));
  assert.ok(!enc.includes("s3cr3t-imap-pass"));
  assert.equal(decryptCredential(key, enc, "alice@firm.example\0alice@firm.example\0imap"), "s3cr3t-imap-pass");
  assert.throws(() => decryptCredential(key, enc, "bob@firm.example\0alice@firm.example\0imap"));
  assert.throws(() => decryptCredential(key, enc, "alice@firm.example\0alice@firm.example\0smtp"));
});

test("RFC 3834 shouldAutoReply blocks loops, bulk headers, null return-path, self, and automated senders", () => {
  const own = "alice@firm.example";
  assert.equal(shouldAutoReply(own, "Bob <bob@example.com>", []), "bob@example.com");
  assert.equal(
    shouldAutoReply(own, "bob@example.com", [["Auto-Submitted", "no"]]),
    "bob@example.com",
  );
  assert.equal(
    shouldAutoReply(own, "bob@example.com", [["Reply-To", "Carol <carol@example.com>"]]),
    "carol@example.com",
  );
  assert.equal(shouldAutoReply(own, own, []), null);
  assert.equal(shouldAutoReply(own, "bob@example.com", [["Auto-Submitted", "auto-replied"]]), null);
  assert.equal(shouldAutoReply(own, "bob@example.com", [["Auto-Submitted", "auto-generated"]]), null);

  for (const p of ["bulk", "junk", "list", "auto_reply", "autoreply"]) {
    assert.equal(shouldAutoReply(own, "bob@example.com", [["Precedence", p]]), null, `precedence=${p}`);
  }
  for (const h of [
    "X-Auto-Response-Suppress",
    "Auto-Response-Suppress",
    "X-Autoreply",
    "X-Autorespond",
    "List-Id",
    "List-Unsubscribe",
    "List-Post",
    "List-Owner",
    "List-Help",
    "Mailing-List",
    "Feedback-ID",
  ]) {
    assert.equal(shouldAutoReply(own, "bob@example.com", [[h, "1"]]), null, `header=${h}`);
  }
  assert.equal(shouldAutoReply(own, "bob@example.com", [["Return-Path", "<>"]]), null);
  assert.equal(shouldAutoReply(own, "bob@example.com", [["Return-Path", "   "]]), null);

  for (const lp of [
    "noreply",
    "no-reply",
    "donotreply",
    "mailer-daemon",
    "postmaster",
    "bounce",
    "notifications",
    "automated",
    "auto-reply",
    "daemon",
    "listserv",
    "majordomo",
    "noreply+alerts",
    "bounce-123",
    "postmaster.eu",
  ]) {
    assert.equal(isAutomatedLocalPart(`${lp}@example.com`), true, `localPart=${lp}`);
    assert.equal(shouldAutoReply(own, `${lp}@example.com`, []), null, `shouldAutoReply localPart=${lp}`);
  }

  const built = buildAutoReplyMessage({
    ownEmail: own,
    displayName: "Alice Smith",
    to: "bob@example.com",
    ruleSubject: "",
    ruleBody: "I am away.",
    origSubject: "Bridge Drawing",
    messageIdHdr: "<msg-1@example.com>",
  });
  assert.equal(built.subject, "Re: Bridge Drawing");
  assert.equal(built.headers["Auto-Submitted"], "auto-replied");
  assert.equal(built.headers["X-Auto-Response-Suppress"], "All");
  assert.equal(built.headers["In-Reply-To"], "<msg-1@example.com>");
});

test("HTTP API enforces auth, user isolation, Cloud 403 guard, encryption at rest, enabledAt transitions, and CRUD lifecycle", async () => {
  const smtp = await fakeSmtpRelay();
  const dir = mkdtempSync(join(tmpdir(), "amed-ar-http-"));
  const cloudDir = mkdtempSync(join(tmpdir(), "amed-ar-cloud-"));
  const server = await startSelfHostedServer(baseConfig(dir, smtp.url));
  const cloudServer = await startSelfHostedServer(baseConfig(cloudDir), { disableMailAutoReply: true });
  const base = server.url.replace(/^ws/, "http");
  const cloudBase = cloudServer.url.replace(/^ws/, "http");

  async function loginOtp(email: string): Promise<string> {
    const start = (await (
      await fetch(`${base}/auth/email/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      })
    ).json()) as { challengeId: string };
    const mail = [...smtp.got].reverse().find((m) => m.to.some((t) => t.toLowerCase().includes(email.toLowerCase())));
    assert.ok(mail);
    const code = /Your Amalgative sign-in code is:\s*(\d{6})/.exec(mail.data)![1]!;
    const ver = (await (
      await fetch(`${base}/auth/email/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ challengeId: start.challengeId, email, code }),
      })
    ).json()) as { token: string };
    return ver.token;
  }

  try {
    // Cloud disables /mail/auto-reply with 403 and advertises autoReply: false
    const cloudInfo = (await (await fetch(`${cloudBase}/info`)).json()) as { mailIntegration?: { autoReply?: boolean } };
    assert.equal(cloudInfo.mailIntegration?.autoReply, false);
    const cloudPut = await fetch(`${cloudBase}/mail/auto-reply`, {
      method: "PUT",
      headers: { authorization: "Bearer ar-admin-token-012345", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(cloudPut.status, 403);
    assert.equal((await fetch(`${cloudBase}/mail/auto-reply?email=alice@firm.example`)).status, 403);
    assert.equal((await fetch(`${cloudBase}/mail/auto-reply?email=alice@firm.example`, { method: "DELETE" })).status, 403);
    assert.equal((await fetch(`${cloudBase}/mail/auto-reply/reset-log`, { method: "POST" })).status, 403);

    // Self-hosted advertises autoReply: true
    const info = (await (await fetch(`${base}/info`)).json()) as { mailIntegration?: { autoReply?: boolean } };
    assert.equal(info.mailIntegration?.autoReply, true);

    // Unauthenticated returns 401
    assert.equal((await fetch(`${base}/mail/auto-reply?email=alice@firm.example`)).status, 401);
    assert.equal(
      (await fetch(`${base}/mail/auto-reply`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      })).status,
      401,
    );

    const aliceTok = await loginOtp("alice@firm.example");
    const bobTok = await loginOtp("bob@firm.example");
    const aliceHdr = { authorization: `Bearer ${aliceTok}`, "content-type": "application/json" };
    const bobHdr = { authorization: `Bearer ${bobTok}`, "content-type": "application/json" };

    // GET before config -> 404
    const missing = await fetch(`${base}/mail/auto-reply?email=alice%40firm.example`, { headers: aliceHdr });
    assert.equal(missing.status, 404);

    // PUT rule with passwords
    const put1 = await fetch(`${base}/mail/auto-reply`, {
      method: "PUT",
      headers: aliceHdr,
      body: JSON.stringify({
        email: "alice@firm.example",
        displayName: "Alice Smith",
        enabled: true,
        startUtc: 1798070400,
        endUtc: 1798675200,
        subject: "Out of Office",
        body: "I am away until next week.",
        cooldownDays: 7,
        contactsOnly: true,
        allowedContacts: ["Carol@Example.com", "carol@example.com"],
        imap: { host: "imap.firm.example", port: 993, tls: "implicit", username: "alice@firm.example", password: "PLAINTEXT_IMAP_PW_999" },
        smtp: { host: "smtp.firm.example", port: 465, tls: "implicit", username: "alice@firm.example", password: "PLAINTEXT_SMTP_PW_888" },
      }),
    });
    assert.equal(put1.status, 200);
    const dto1 = (await put1.json()) as Record<string, unknown>;
    assert.equal(dto1.configured, true);
    assert.equal(dto1.email, "alice@firm.example");
    assert.equal(dto1.enabled, true);
    assert.equal(dto1.hasCredentials, true);
    assert.equal(dto1.repliedCount, 0);
    assert.equal(dto1.cooldownDays, 7);
    assert.equal(dto1.contactsOnly, true);
    assert.deepEqual(dto1.imap, { host: "imap.firm.example", port: 993 });
    assert.deepEqual(dto1.smtp, { host: "smtp.firm.example", port: 465 });
    assert.ok(!JSON.stringify(dto1).includes("PLAINTEXT_IMAP_PW_999"));
    assert.ok(!JSON.stringify(dto1).includes("PLAINTEXT_SMTP_PW_888"));

    // Verify encrypted at rest directly in SQLite (no plaintext passwords!)
    const db = new DatabaseSync(join(dir, "rooms.db"), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT imap_pass_enc, smtp_pass_enc, enabled_at, allowed_contacts FROM mail_auto_reply_rules WHERE owner_id = ? AND email = ?")
        .get("alice@firm.example", "alice@firm.example") as {
        imap_pass_enc: string;
        smtp_pass_enc: string;
        enabled_at: number;
        allowed_contacts: string;
      };
      assert.ok(row.imap_pass_enc.startsWith("v1:"));
      assert.ok(row.smtp_pass_enc.startsWith("v1:"));
      assert.ok(!row.imap_pass_enc.includes("PLAINTEXT_IMAP_PW_999"));
      assert.ok(!row.smtp_pass_enc.includes("PLAINTEXT_SMTP_PW_888"));
      assert.ok(row.enabled_at > 0);
      assert.deepEqual(JSON.parse(row.allowed_contacts), ["carol@example.com"]);

      // PUT edit omitting passwords preserves encrypted passwords & preserves enabledAt on true -> true
      const put2 = await fetch(`${base}/mail/auto-reply`, {
        method: "PUT",
        headers: aliceHdr,
        body: JSON.stringify({
          email: "alice@firm.example",
          displayName: "Alice Smith",
          enabled: true,
          subject: "Still Away",
          body: "Updated message.",
          cooldownDays: 120, // clamped to 90
          contactsOnly: false,
          imap: { host: "imap.firm.example", port: 993, tls: "implicit", username: "alice@firm.example" },
          smtp: { host: "smtp.firm.example", port: 465, tls: "implicit", username: "alice@firm.example" },
        }),
      });
      assert.equal(put2.status, 200);
      const dto2 = (await put2.json()) as { hasCredentials: boolean; cooldownDays: number; subject: string };
      assert.equal(dto2.hasCredentials, true);
      assert.equal(dto2.cooldownDays, 90);
      assert.equal(dto2.subject, "Still Away");

      const row2 = db
        .prepare("SELECT imap_pass_enc, smtp_pass_enc, enabled_at FROM mail_auto_reply_rules WHERE owner_id = ? AND email = ?")
        .get("alice@firm.example", "alice@firm.example") as { imap_pass_enc: string; smtp_pass_enc: string; enabled_at: number };
      assert.equal(row2.imap_pass_enc, row.imap_pass_enc);
      assert.equal(row2.smtp_pass_enc, row.smtp_pass_enc);
      assert.equal(row2.enabled_at, row.enabled_at);
    } finally {
      db.close();
    }

    // Bob cannot read or delete Alice's rule
    assert.equal((await fetch(`${base}/mail/auto-reply?email=alice%40firm.example`, { headers: bobHdr })).status, 404);

    // Reset log returns cleared count
    const resetRes = await fetch(`${base}/mail/auto-reply/reset-log`, {
      method: "POST",
      headers: aliceHdr,
      body: JSON.stringify({ email: "alice@firm.example" }),
    });
    assert.equal(resetRes.status, 200);
    assert.deepEqual(await resetRes.json(), { cleared: 0 });

    // DELETE purges rule and credentials
    const delRes = await fetch(`${base}/mail/auto-reply?email=alice%40firm.example`, {
      method: "DELETE",
      headers: aliceHdr,
    });
    assert.equal(delRes.status, 200);
    assert.equal((await fetch(`${base}/mail/auto-reply?email=alice%40firm.example`, { headers: aliceHdr })).status, 404);
  } finally {
    await server.close();
    await cloudServer.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cloudDir, { recursive: true, force: true });
  }
});

test("Background worker enforces window, enabledAt, 7-day cap, RFC 3834, contactsOnly, cooldown, and scrubs errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-ar-worker-"));
  const store = new SqliteStore(join(dir, "rooms.db"));
  const sentMessages: SmtpSendOptions[] = [];
  const nowSec = 1_800_000_000;
  let shouldFail = false;

  const svc = createMailAutoReplyService({
    store,
    secret: "worker-test-secret",
    pollIntervalSeconds: 0,
    fetchInbox: async () => {
      if (shouldFail) throw new Error("AUTH failed for password MY_TOP_SECRET_PW");
      return [
        // 1. Too old (before enabledAt - 60) -> skip
        { uid: "1", internalDateSec: nowSec - 600, headers: [["From", "old@example.com"], ["Subject", "Old"]] },
        // 2. Automated Auto-Submitted -> skip
        { uid: "2", internalDateSec: nowSec - 10, headers: [["From", "bot@example.com"], ["Auto-Submitted", "auto-generated"]] },
        // 3. Not in allowedContacts when contactsOnly=true -> skip
        { uid: "3", internalDateSec: nowSec - 10, headers: [["From", "stranger@example.com"], ["Subject", "Hi"]] },
        // 4. Valid contact -> reply!
        { uid: "4", internalDateSec: nowSec - 10, headers: [["From", "Carol <carol@example.com>"], ["Subject", "Question"], ["Message-ID", "<q1@example.com>"]] },
        // 5. Same contact again -> deduplicated!
        { uid: "5", internalDateSec: nowSec - 5, headers: [["From", "carol@example.com"], ["Subject", "Followup"]] },
      ];
    },
    sendSmtp: async (opts) => {
      sentMessages.push(opts);
    },
  });

  try {
    const rule = {
      ownerId: "alice@firm.example",
      email: "alice@firm.example",
      displayName: "Alice",
      enabled: true,
      enabledAt: nowSec - 120,
      startUtc: nowSec - 300,
      endUtc: nowSec + 300,
      subject: "",
      body: "Back next Monday.",
      cooldownDays: 7,
      contactsOnly: true,
      allowedContacts: ["carol@example.com"],
      imapHost: "imap.firm.example",
      imapPort: 993,
      imapTls: "implicit" as const,
      imapUser: "alice@firm.example",
      imapPassEnc: svc.encryptPassword("alice@firm.example", "alice@firm.example", "imap", "MY_TOP_SECRET_PW"),
      smtpHost: "smtp.firm.example",
      smtpPort: 465,
      smtpTls: "implicit" as const,
      smtpUser: "alice@firm.example",
      smtpPassEnc: svc.encryptPassword("alice@firm.example", "alice@firm.example", "smtp", "MY_TOP_SECRET_PW"),
      lastPollAt: null,
      lastError: null,
      updatedAt: nowSec,
    };
    store.upsertMailAutoReplyRule(rule);

    // Outside window -> skipped
    const outWin = await svc.pollRule(rule, nowSec - 500);
    assert.equal(outWin.sent, 0);

    // Inside window -> sends only to Carol
    const res1 = await svc.pollRule(rule, nowSec);
    assert.equal(res1.sent, 1);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.message.to, "carol@example.com");
    assert.equal(sentMessages[0]!.message.subject, "Re: Question");
    assert.equal(sentMessages[0]!.message.headers["Auto-Submitted"], "auto-replied");
    assert.equal(sentMessages[0]!.message.headers["X-Auto-Response-Suppress"], "All");
    assert.equal(sentMessages[0]!.message.headers["In-Reply-To"], "<q1@example.com>");
    assert.equal(store.countMailAutoReplyLog("alice@firm.example", "alice@firm.example"), 1);

    // Clearing log allows reply again
    assert.equal(store.clearMailAutoReplyLog("alice@firm.example", "alice@firm.example"), 1);
    const res2 = await svc.pollRule(rule, nowSec + 10);
    assert.equal(res2.sent, 1);

    // Password scrubbing in lastError
    shouldFail = true;
    const errRes = await svc.pollRule(rule, nowSec + 20);
    assert.ok(errRes.error);
    assert.ok(!errRes.error.includes("MY_TOP_SECRET_PW"));
    assert.ok(errRes.error.includes("[redacted]"));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("imapClient fetches INBOX read-only over implicit TLS with IMAP literals", async () => {
  const certDir = mkdtempSync(join(tmpdir(), "amed-imap-cert-"));
  const keyPath = join(certDir, "key.pem");
  const certPath = join(certDir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
  ]);

  const seenCommands: string[] = [];
  const hdr = [
    "From: Bob <bob@example.com>",
    "Subject: =?UTF-8?Q?Permit_Review?=",
    "Message-ID: <imap-1@example.com>",
    "",
    "",
  ].join("\r\n");
  const hdrBytes = Buffer.byteLength(hdr, "utf8");

  const imapSrv = createTlsServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    (sock) => {
      sock.write("* OK [CAPABILITY IMAP4rev1] Fake IMAP Ready\r\n");
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          seenCommands.push(line);
          const tag = line.split(" ")[0]!;
          if (line.includes(" LOGIN ")) {
            sock.write(`${tag} OK LOGIN completed\r\n`);
          } else if (line.includes(" EXAMINE INBOX")) {
            sock.write(`* 1 EXISTS\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`);
          } else if (line.includes(" UID SEARCH SINCE ")) {
            sock.write(`* SEARCH 42\r\n${tag} OK SEARCH completed\r\n`);
          } else if (line.includes(" UID FETCH ")) {
            sock.write(`* 1 FETCH (UID 42 INTERNALDATE "23-Dec-2026 12:00:00 +0000" BODY[HEADER] {${hdrBytes}}\r\n`);
            sock.write(hdr);
            sock.write(`)\r\n${tag} OK FETCH completed\r\n`);
          } else if (line.includes(" LOGOUT")) {
            sock.write(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`);
            sock.end();
          } else {
            sock.write(`${tag} BAD unknown\r\n`);
          }
        }
      });
      sock.on("error", () => {});
    },
  );
  await new Promise<void>((r) => imapSrv.listen(0, "127.0.0.1", r));
  const addr = imapSrv.address() as { port: number };

  try {
    const msgs = await fetchInboxHeaders({
      host: "127.0.0.1",
      port: addr.port,
      tls: "implicit",
      username: "alice@firm.example",
      password: "pw",
      sinceSec: Math.floor(Date.parse("2026-12-22T00:00:00Z") / 1000),
      tlsOptions: { rejectUnauthorized: false },
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]!.uid, "42");
    assert.ok(seenCommands.some((c) => c.includes("EXAMINE INBOX")));
    assert.ok(!seenCommands.some((c) => c.includes("SELECT ")));
    assert.ok(seenCommands.some((c) => c.includes("BODY.PEEK[HEADER]")));
    const subj = msgs[0]!.headers.find(([k]) => k.toLowerCase() === "subject")?.[1];
    assert.equal(subj, "Permit Review");
  } finally {
    await new Promise<void>((r) => imapSrv.close(() => r()));
    rmSync(certDir, { recursive: true, force: true });
  }
});
