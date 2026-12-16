/**
 * Drive the self-hosted admin console (`apps/self-hosted/src/admin.html`) in a REAL browser
 * against a REAL throwaway server, and read every result back over HTTP — never only from
 * the page, because a page that says "done" is the thing under test.
 *
 * Run (from the repo root; Playwright is deliberately NOT a dependency of this repo):
 *
 *   PW_MODULES=~/.cache/pw/node_modules node tools/admin-probe.mjs            # drive it once
 *   PW_MODULES=~/.cache/pw/node_modules node tools/admin-probe.mjs --prove    # + every mutation must go RED
 *   … --mutate=<name>     run one mutation (expect a failure)
 *   … --shot=<file.png>   where the 1000 px screenshot goes (default: $TMPDIR/admin-console.png)
 *   … --headed            watch it
 *
 * What it boots: `startSelfHostedServer` from THIS checkout, in-process, on a free port, with a
 * temp data dir, `dev: true`, an admin token, a shared host code, and email pointed at a tiny
 * fake SMTP relay in this process — so "the relay accepted it" is observed at the relay.
 *
 * ⚠ Mutations are applied to the PAGE as served (Playwright intercepts `/admin`), never to the
 * file on disk, and each one first asserts that its target text exists — a mutation that
 * matched nothing would "fail to fail" for the wrong reason and prove nothing.
 */

import { createRequire } from "node:module";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE_FILE = join(ROOT, "apps/self-hosted/src/admin.html");
const ADMIN = "admin-token-for-the-admin-probe";
const SHARED_HOST_CODE = "PROBE-SHARED-HOST-CODE-7Q";

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    try {
      const req = createRequire(import.meta.url);
      const entry = req.resolve("playwright", { paths: [process.env.PW_MODULES || ""] });
      const mod = await import(pathToFileURL(entry).href);
      /* ⚠ playwright's entry is CJS: a dynamic import puts the exports on `.default`. */
      return mod.chromium ? mod : mod.default;
    } catch {
      console.error("playwright is not resolvable — install it outside this repo and point PW_MODULES at it:");
      console.error("  npm i playwright --prefix ~/.cache/pw");
      console.error("  PW_MODULES=~/.cache/pw/node_modules node tools/admin-probe.mjs");
      process.exit(2);
    }
  }
}

/* ── the mutations: each must turn the probe RED ──────────────────────────── */

const MUTATIONS = {
  /* The delete confirm step is skipped: clicking Delete deletes at once. */
  "no-delete-confirm": [["const yes = await confirmStep({\n      title: `Delete", "const yes = true || await confirmStep({\n      title: `Delete"]],
  /* The page shows something other than the key the server returned. */
  "rekey-wrong-key": [["r.body.hostKey, `", "id, `"]],
  /* The page keeps the shown-once key in the tab's storage. */
  "rekey-stored": [["if (!r.ok) { say(K.msg, refusal(r, \"the new key\")", "sessionStorage.setItem(\"last-host-key\", r.body && r.body.hostKey); if (!r.ok) { say(K.msg, refusal(r, \"the new key\")"]],
  /* "Done" hides the box but leaves the secret in the page. */
  "once-only-hidden": [["    box.innerHTML = \"\";\n    box.classList.add(\"hidden\");", "    box.classList.add(\"hidden\");"]],
  /* A failed call says "Failed" instead of the server's reason. */
  "generic-failure": [["return `Not done. The server said: ${said || \"no reason given\"} (HTTP ${r.status}).`;", "return \"Failed.\";"]],
};

function pageSource(mutation) {
  let src = readFileSync(PAGE_FILE, "utf8");
  if (!mutation) return src;
  const edits = MUTATIONS[mutation];
  if (!edits) throw new Error(`no mutation named ${mutation}; have: ${Object.keys(MUTATIONS).join(", ")}`);
  for (const [from, to] of edits) {
    if (!src.includes(from)) throw new Error(`mutation ${mutation}: its target text is not in admin.html any more — update the mutation`);
    src = src.replace(from, to);
  }
  return src;
}

/* ── a fake SMTP relay: accepts everything, remembers what it was given ──────── */

async function fakeRelay() {
  const got = [];
  const srv = createServer((sock) => {
    let inData = false;
    let buf = "";
    let msg = { from: "", to: [], data: "" };
    sock.write("220 probe-relay ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") { inData = false; got.push(msg); msg = { from: "", to: [], data: "" }; sock.write("250 2.0.0 queued\r\n"); }
          else msg.data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO")) sock.write("250-probe-relay\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 probe-relay\r\n");
        else if (up.startsWith("MAIL FROM:")) { msg.from = line.slice(10).trim(); sock.write("250 OK\r\n"); }
        else if (up.startsWith("RCPT TO:")) { msg.to.push(line.slice(8).trim()); sock.write("250 OK\r\n"); }
        else if (up === "DATA") { inData = true; sock.write("354 go ahead\r\n"); }
        else if (up === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
        else if (up === "RSET" || up === "NOOP") sock.write("250 OK\r\n");
        else sock.write("502 not here\r\n");
      }
    });
    sock.on("error", () => {});
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { port: srv.address().port, got, close: () => new Promise((r) => srv.close(r)) };
}

/* ── one run ───────────────────────────────────────────────────────────────── */

async function run({ mutation = null, shot = null, headed = false, log = console.log }) {
  const pw = await loadPlaywright();
  const { startSelfHostedServer } = await import(pathToFileURL(join(ROOT, "apps/self-hosted/src/server.ts")).href);
  const relay = await fakeRelay();
  const webhookHits = [];
  const webhookSrv = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      webhookHits.push({
        event: String(req.headers["x-amalgative-event"] ?? ""),
        sig: String(req.headers["x-amalgative-signature-256"] ?? ""),
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => webhookSrv.listen(0, "127.0.0.1", r));
  const webhookUrl = `http://127.0.0.1:${webhookSrv.address().port}/hook`;
  const dataDir = mkdtempSync(join(tmpdir(), "admin-probe-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "",
    adminToken: ADMIN, maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined,
    allowlistOnly: false, workspaceId: "wsp_probe", hostCode: SHARED_HOST_CODE,
    smtpUrl: `smtp://127.0.0.1:${relay.port}`, mailFrom: "\"Amalgative Huddle\" <huddle@probe.example>", publicUrl: "http://review.probe.example:8788",
  });
  const http = server.url.replace(/^ws/, "http");
  const browser = await pw.chromium.launch({ headless: !headed });
  const steps = [];
  const check = (ok, what) => {
    steps.push({ ok: !!ok, what });
    if (!ok) throw new Error(`✗ ${what}`);
    log(`   ✓ ${what}`);
  };

  /* HTTP, as the admin — the independent reading of every result. */
  const call = async (method, path, body, token = ADMIN) => {
    const r = await fetch(`${http}${path}`, {
      method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await r.text();
    let b = text; try { b = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: b };
  };
  const huddleRow = async (id) => (await call("GET", "/admin/huddles")).body.huddles.find((h) => h.huddleId === id);
  const planroomRow = async (id) => (await call("GET", "/admin/planrooms")).body.planrooms.find((p) => p.planroomId === id);

  try {
    /* ── seed: Huddles in three states, a Plan Room ─────────────────────────── */
    const mk = async (title, extra = {}) => {
      const r = await call("POST", "/huddles", { title, identity: "ann@firm.example", mode: "open", openRole: "markup", ...extra });
      if (r.status !== 201) throw new Error(`seed ${title}: ${JSON.stringify(r)}`);
      return r.body;
    };
    const hA = await mk("Level 3 coordination");
    const hB = await mk("Façade review", { mode: "invite" });
    const hC = await mk("Stair core RFI walk");
    const hD = await mk("Kept forever", {});
    /* Finish C (FINISHED, with a delete date); set D to keep-until-deleted. */
    const hostC = (await call("POST", "/huddles/join", { code: hC.code, identity: "ann@firm.example", hostKey: hC.hostKey }, null)).body.ticket;
    await call("POST", `/huddles/${hC.huddleId}/finish`, {}, hostC);
    const done = await call("POST", `/huddles/${hC.huddleId}/complete`, { artifacts: [] }, hostC);
    if (done.status !== 200) throw new Error(`seed finish: ${JSON.stringify(done)}`);
    const hostD = (await call("POST", "/huddles/join", { code: hD.code, identity: "ann@firm.example", hostKey: hD.hostKey }, null)).body.ticket;
    await call("POST", `/huddles/${hD.huddleId}/retention`, { days: null }, hostD);
    const pr = (await call("POST", "/planrooms", { title: "Tower A drawings", identity: "bo@firm.example", mode: "invite" })).body;
    const pr2 = (await call("POST", "/planrooms", { title: "Old tender set", identity: "bo@firm.example", mode: "open" })).body;
    const ds = (await call("POST", "/draft-spaces", { title: "Structural XREFs", identity: "cy@firm.example", mode: "open" })).body;

    /* ── open the page, as served (or mutated) ──────────────────────────────── */
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    const requested = [];
    page.on("request", (r) => requested.push(r.url()));
    if (mutation) {
      const src = pageSource(mutation);
      await page.route(`${http}/admin`, (route) => route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: src }));
    }
    await page.goto(`${http}/admin`);
    await page.fill("#tokenInput", ADMIN);
    await page.click("#connectBtn");
    await page.waitForSelector("#consoleRoot:not(.hidden)");
    await page.waitForSelector("#statusBar");
    check(/Apache-2\.0/.test(await page.locator("#licenseBadge").innerText()), "the header shows Apache-2.0");
    check((await page.locator("#statStorage").innerText()).includes("KB") || (await page.locator("#statStorage").innerText()).includes("B"), "the status bar shows SQLite/storage footprint");
    check((await page.locator("#statUrl [data-act=copy-text]").count()) === 1, "the status bar has a Copy button for the server URL");
    check((await page.locator("#statVersion").innerText()).trim().length > 0 && (await page.locator("#overviewKpis .kpi").count()) >= 4, "Overview renders version and KPI cards");
    check((await page.locator("#readinessList > div").count()) >= 4, "Overview renders Server Readiness checklist");
    const assertNoOverflow = async (tabName) => {
      const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check(ov <= 0, `${tabName}: no horizontal scroll at 1000 px (overflow ${ov}px)`);
    };
    await assertNoOverflow("Overview");

    /* ── Overview: generate room join code + Copy button ───────────────────── */
    await page.fill("#roomInput", "project:probe-room");
    await page.click("#makeCodeBtn");
    await page.waitForSelector("#codeMsg [data-secret]");
    const roomCode = (await page.locator("#codeMsg [data-secret]").innerText()).trim();
    check(/^[0-9a-f]{8}$/.test(roomCode), `Overview generated a room join code (${roomCode})`);
    check((await page.locator("#codeMsg [data-act=copy-text]").count()) === 1, "generated room join code has a Copy button");

    /* ── Switch to Huddles tab ─────────────────────────────────────────────── */
    await page.click("#tab-huddles");
    await page.waitForSelector("#panel-huddles:not(.hidden)");
    await page.waitForSelector(`tr[data-huddle="${hA.huddleId}"]`);
    log(" connected");

    /* ── the token ──────────────────────────────────────────────────────────── */
    check(!requested.some((u) => u.includes(ADMIN)), "the admin token is in no request URL");
    const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
    check(Object.keys(storage.local).length === 0, "nothing in localStorage");

    /* ── Huddles: the table matches the server ─────────────────────────────── */
    const listed = (await call("GET", "/admin/huddles")).body.huddles;
    for (const h of listed) {
      const row = page.locator(`tr[data-huddle="${h.huddleId}"]`);
      const text = await row.innerText();
      check(text.includes(h.title) && text.includes(String(h.round)), `row for “${h.title}” shows its title and round (${h.round})`);
    }
    const stateC = await page.locator(`tr[data-huddle="${hC.huddleId}"]`).innerText();
    check(/Finished/.test(stateC), "a finished Huddle reads Finished");
    const cPurge = (await huddleRow(hC.huddleId)).purgeAt;
    const shownPurge = await page.locator(`tr[data-huddle="${hC.huddleId}"] time`).getAttribute("datetime");
    check(shownPurge === new Date(cPurge).toISOString(), `the finished Huddle's delete date is the server's purgeAt (${shownPurge})`);
    check(/Kept until deleted/.test(await page.locator(`tr[data-huddle="${hD.huddleId}"]`).innerText()), "a keep-until-deleted Huddle says so");
    check(/30 days after it finishes/.test(await page.locator(`tr[data-huddle="${hA.huddleId}"]`).innerText()), "an open Huddle says when its countdown will start");
    await page.fill("#huddleFilter", "Façade");
    check((await page.locator(`tr[data-huddle="${hB.huddleId}"]`).count()) === 1 && (await page.locator(`tr[data-huddle="${hA.huddleId}"]`).count()) === 0, "Huddles search filter narrows rows");
    await page.fill("#huddleFilter", "");

    /* ── Hosts: shared code status, issue, re-issue, remove ─────────────────── */
    await page.click("#tab-hosts");
    await page.waitForSelector("#panel-hosts:not(.hidden)");
    const shared = await page.locator("#sharedHostCode").innerText();
    check(/Shared host code: set/.test(shared), "the page says a shared host code is set");
    check(!(await page.content()).includes(SHARED_HOST_CODE), "the page never shows the shared host code itself");
    check(/Mode:\s*off/.test(await page.locator("#authSummary").innerText()), "Hosts & Access displays Identity mode summary");
    await assertNoOverflow("Hosts & Access");

    await page.fill("#hostIdentity", "Cy@Firm.example");
    await page.click("#issueHostBtn");
    await page.waitForSelector("#hostOnce:not(.hidden) [data-secret]");
    const code1 = (await page.locator("#hostOnce [data-secret]").innerText()).trim();
    check(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code1), `the personal host code is shown (${code1})`);
    check((await call("POST", "/huddles", { title: "by cy", identity: "cy@firm.example", hostCode: code1 }, null)).status === 201, "over HTTP: the shown code starts a Huddle for cy@firm.example");
    check((await call("POST", "/huddles", { title: "by eve", identity: "eve@firm.example", hostCode: code1 }, null)).status === 403, "over HTTP: the same code is refused for anyone else");
    await page.waitForSelector("#hostsBody code:text('cy@firm.example')");
    check(true, "the new host is listed");

    await page.click("#hostOnce [data-act=close-once]");
    check(!(await page.content()).includes(code1), "Done removes the code from the page, not just from view");

    await page.fill("#hostIdentity", "cy@firm.example");
    await page.click("#issueHostBtn");
    await page.waitForSelector("#hostOnce:not(.hidden) [data-secret]");
    const code2 = (await page.locator("#hostOnce [data-secret]").innerText()).trim();
    check(/replaced their previous code/.test(await page.locator("#hostOnce").innerText()), "a re-issue says it replaced the old code");
    check((await call("POST", "/huddles", { title: "old", identity: "cy@firm.example", hostCode: code1 }, null)).status === 403, "over HTTP: the replaced code no longer works");
    check((await call("POST", "/huddles", { title: "new", identity: "cy@firm.example", hostCode: code2 }, null)).status === 201, "over HTTP: the new code does");
    await page.click("#hostOnce [data-act=close-once]");

    await page.click(`#hostsBody [data-act=remove-host][data-id="cy@firm.example"]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmCancel");
    check((await call("GET", "/admin/huddle-hosts")).body.hosts.some((h) => h.identity === "cy@firm.example"), "Cancel on Remove leaves the host in place (HTTP)");
    await page.click(`#hostsBody [data-act=remove-host][data-id="cy@firm.example"]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#hostsMsg.ok");
    check(!(await call("GET", "/admin/huddle-hosts")).body.hosts.some((h) => h.identity === "cy@firm.example"), "Remove took the host off the list (HTTP)");
    check((await call("POST", "/huddles", { title: "gone", identity: "cy@firm.example", hostCode: code2 }, null)).status === 403, "over HTTP: a removed host's code is refused");

    /* ── Re-key a Huddle: shown once, works, the old one does not ──────────── */
    await page.click("#tab-huddles");
    await page.waitForSelector("#panel-huddles:not(.hidden)");
    await page.click(`tr[data-huddle="${hA.huddleId}"] [data-act=rekey-huddle]`);
    await page.waitForSelector("#confirmDlg[open]");
    check(/stops working now/.test(await page.locator("#confirmBody").innerText()), "the re-key confirm says the current key stops working");
    await page.click("#confirmOk");
    await page.waitForSelector("#huddleOnce:not(.hidden) [data-secret]");
    const newKey = (await page.locator("#huddleOnce [data-secret]").innerText()).trim();
    const asNew = await call("POST", "/huddles/join", { code: hA.code, identity: "ann@firm.example", hostKey: newKey }, null);
    check(asNew.body.role === "host", "over HTTP: the key the page showed makes its holder the host");
    const asOld = await call("POST", "/huddles/join", { code: hA.code, identity: "ann@firm.example", hostKey: hA.hostKey }, null);
    check(asOld.body.role !== "host", `over HTTP: the old key no longer does (role ${asOld.body.role})`);
    check(/Shown once/.test(await page.locator("#huddleOnce").innerText()), "the page says the key is shown once");
    if (shot) {
      await page.screenshot({ path: shot, fullPage: true });
      log(`   · screenshot → ${shot}`);
    }
    const store = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    check(!store.includes(newKey), "the new key is in neither localStorage nor sessionStorage");
    await page.click("#huddleOnce [data-act=close-once]");
    check(!(await page.content()).includes(newKey), "Done removes the key from the page");
    await page.reload();
    await page.waitForSelector("#consoleRoot:not(.hidden)");
    await page.click("#tab-huddles");
    await page.waitForSelector("#panel-huddles:not(.hidden)");
    await page.waitForSelector(`tr[data-huddle="${hA.huddleId}"]`);
    check(!(await page.content()).includes(newKey), "after a reload the key is nowhere on the page — shown once");

    /* ── Delete a Huddle: confirm first, then gone for everyone ────────────── */
    await page.click(`tr[data-huddle="${hB.huddleId}"] [data-act=delete-huddle]`);
    const dialogUp = await page.waitForSelector("#confirmDlg[open]", { timeout: 2000 }).then(() => true, () => false);
    check(dialogUp, "Delete asks first");
    check((await huddleRow(hB.huddleId)).state === "open", "over HTTP: with the confirm still open, the Huddle still exists");
    const warn = await page.locator("#confirmBody").innerText();
    check(/cannot be undone/.test(warn) && /markup/.test(warn) && /archive/.test(warn) && /download link/.test(warn), "the confirm says what goes (drawings, markups, archive, links) and that it cannot be undone");
    await page.click("#confirmCancel");
    await page.waitForTimeout(200);
    check((await huddleRow(hB.huddleId)).state === "open", "over HTTP: Cancel deleted nothing");
    await page.click(`tr[data-huddle="${hB.huddleId}"] [data-act=delete-huddle]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#huddlesMsg.ok");
    check((await huddleRow(hB.huddleId)).state === "purged", "over HTTP: confirmed, the Huddle is purged");
    check((await call("POST", "/huddles/join", { code: hB.code, identity: "x@firm.example" }, null)).status === 410, "over HTTP: its join code answers 410");
    await page.waitForSelector(`tr[data-huddle="${hB.huddleId}"]`, { state: "detached" });
    await page.click("label.toggle:has(#showDeletedHuddles)");
    await page.waitForSelector(`tr[data-huddle="${hB.huddleId}"].gone`);
    check(/Deleted/.test(await page.locator(`tr[data-huddle="${hB.huddleId}"]`).innerText()), "Show deleted lists it as Deleted, with no actions");

    /* ── A failed call shows the SERVER's reason ───────────────────────────── */
    await page.click(`tr[data-huddle="${hA.huddleId}"] [data-act=rekey-huddle]`);
    await page.waitForSelector("#confirmDlg[open]");
    await call("POST", `/admin/huddles/${hA.huddleId}/delete`, {}); // behind the page's back
    await page.click("#confirmOk");
    await page.waitForSelector("#huddlesMsg.err");
    const refused = await page.locator("#huddlesMsg").innerText();
    check(/purged/.test(refused) && /HTTP 410/.test(refused), `a re-key of a Huddle deleted meanwhile shows the server's reason: “${refused}”`);
    check((await page.locator("#huddleOnce [data-secret]").count()) === 0, "…and shows no key");

    /* ── Plan Rooms: re-key and delete ─────────────────────────────────────── */
    await page.click("#tab-planrooms");
    await page.waitForSelector("#panel-planrooms:not(.hidden)");
    await page.waitForSelector(`tr[data-planroom="${pr.planroomId}"]`);
    check(/Tower A drawings/.test(await page.locator("#planroomsBody").innerText()), "the Plan Room is listed");
    await page.click(`tr[data-planroom="${pr.planroomId}"] [data-act=rekey-planroom]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#planroomOnce:not(.hidden) [data-secret]");
    const prKey = (await page.locator("#planroomOnce [data-secret]").innerText()).trim();
    check((await call("POST", "/planrooms/join", { code: pr.code, identity: "bo@firm.example", hostKey: prKey }, null)).body.role === "host", "over HTTP: the Plan Room key the page showed makes its holder the host");
    check((await call("POST", "/planrooms/join", { code: pr.code, identity: "bo@firm.example", hostKey: pr.hostKey }, null)).body.role !== "host", "over HTTP: the old Plan Room key no longer does");
    await page.click("#planroomOnce [data-act=close-once]");

    await page.click(`tr[data-planroom="${pr2.planroomId}"] [data-act=delete-planroom]`);
    const prDialog = await page.waitForSelector("#confirmDlg[open]", { timeout: 2000 }).then(() => true, () => false);
    check(prDialog, "Plan Room Delete asks first");
    check((await planroomRow(pr2.planroomId)).state === "open", "over HTTP: with the confirm open, the Plan Room still exists");
    await page.click("#confirmOk");
    await page.waitForSelector("#planroomsMsg.ok");
    check((await planroomRow(pr2.planroomId)).state === "deleted", "over HTTP: confirmed, the Plan Room is deleted");
    check((await call("POST", "/planrooms/join", { code: pr2.code, identity: "x@firm.example" }, null)).status === 410, "over HTTP: its code answers 410");
    await assertNoOverflow("Plan Rooms & Draft Spaces");

    /* ── Draft Spaces: re-key and delete ───────────────────────────────────── */
    await page.waitForSelector(`tr[data-draftspace="${ds.spaceId}"]`);
    check(/Structural XREFs/.test(await page.locator("#draftSpacesBody").innerText()), "Draft Space is listed");
    await page.click(`tr[data-draftspace="${ds.spaceId}"] [data-act=rekey-draftspace]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#draftSpaceOnce:not(.hidden) [data-secret]");
    const dsKey = (await page.locator("#draftSpaceOnce [data-secret]").innerText()).trim();
    check((await call("POST", "/draft-spaces/join", { code: ds.code, identity: "cy@firm.example", hostKey: dsKey }, null)).body.role === "host", "over HTTP: the Draft Space key the page showed makes its holder the host");
    await page.click("#draftSpaceOnce [data-act=close-once]");
    await page.click(`tr[data-draftspace="${ds.spaceId}"] [data-act=delete-draftspace]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#draftSpacesMsg.ok");
    check((await call("POST", "/draft-spaces/join", { code: ds.code, identity: "x@firm.example" }, null)).status === 410, "over HTTP: deleted Draft Space answers 410");

    /* ── Links & Permissions: mint & revoke Sequence owner token ───────────── */
    await page.click("#tab-links");
    await page.waitForSelector("#panel-links:not(.hidden)");
    await page.fill("#ownerTokenLabel", "Probe Sequence PM");
    await page.click("#issueOwnerTokenBtn");
    await page.waitForSelector("#ownerTokenOnce:not(.hidden) [data-secret]");
    const ownTok = (await page.locator("#ownerTokenOnce [data-secret]").innerText()).trim();
    check(ownTok.startsWith("amw_"), `Workspace Owner Token minted (${ownTok.slice(0, 8)}…)`);
    check((await call("GET", "/workspace/sheets", undefined, ownTok)).status === 200, "over HTTP: minted owner token can read /workspace/sheets");
    await page.click("#ownerTokenOnce [data-act=close-once]");
    check(!(await page.content()).includes(ownTok), "Done removes the owner token from the page");
    const ownId = (await call("GET", "/admin/owner-tokens")).body.tokens.find((t) => t.label === "Probe Sequence PM").id;
    await page.click(`#ownerTokensBody [data-act=revoke-owner-token][data-id="${ownId}"]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#ownerTokensMsg.ok");
    check((await call("GET", "/workspace/sheets", undefined, ownTok)).status === 401, "over HTTP: revoked owner token returns 401");
    await assertNoOverflow("Links & Permissions");

    /* ── Live Rooms & Members tab ──────────────────────────────────────────── */
    await page.click("#tab-rooms");
    await page.waitForSelector("#panel-rooms:not(.hidden)");
    await page.fill("#mId", "member@firm.example");
    await page.click("#addMemberBtn");
    await page.waitForSelector("#membersBody code:text('member@firm.example')");
    check((await call("GET", "/admin/state")).body.members.some((m) => m.id === "member@firm.example"), "over HTTP: member added via Live Rooms & Members tab");
    await assertNoOverflow("Live Rooms & Members");

    /* ── Email & Diagnostics: what went where, observed at the relay; and a refusal ── */
    await page.click("#tab-diagnostics");
    await page.waitForSelector("#panel-diagnostics:not(.hidden)");
    const mailState = (await call("GET", "/admin/mail")).body;
    check((await page.locator("#mailStatus").innerText()).trim() === mailState.status, `the page shows the server's own mail status line (“${mailState.status}”)`);
    await page.fill("#mailTo", "Probe-Admin@Firm.example");
    await page.click("#mailTestBtn");
    await page.waitForSelector("#mailMsg.ok, #mailMsg.err");
    const sent = await page.locator("#mailMsg").innerText();
    check(/probe-admin@firm\.example/.test(sent) && /Amalgative server: test email/.test(sent), `the page says what was sent where: “${sent}”`);
    check(/not the same as delivered/.test(sent), "…and does not claim delivery");
    const atRelay = relay.got.find((m) => m.to.some((t) => /probe-admin@firm\.example/i.test(t)));
    check(!!atRelay && /Subject: Amalgative server: test email/.test(atRelay.data), "at the relay: one message to that address, with that subject");

    await page.fill("#mailTo", "a@x.example, b@y.example");
    await page.click("#mailTestBtn");
    await page.waitForSelector("#mailMsg.err");
    const bad = await page.locator("#mailMsg").innerText();
    check(/not a single mail address/.test(bad) && /HTTP 400/.test(bad), `a refused test shows the server's reason: “${bad}”`);
    check(!relay.got.some((m) => m.to.some((t) => /b@y\.example/.test(t))), "at the relay: nothing was sent to the second address");

    /* ── Diagnostics: Outbound Webhooks + Audit Log ────────────────────────── */
    await page.fill("#webhookUrl", webhookUrl);
    await page.click("#addWebhookBtn");
    await page.waitForSelector("#webhookOnce:not(.hidden) [data-secret]");
    const whSecret = (await page.locator("#webhookOnce [data-secret]").innerText()).trim();
    check(whSecret.startsWith("whsec_"), "Webhook signing secret shown once on creation");
    await page.click("#webhookOnce [data-act=close-once]");
    const whId = (await call("GET", "/admin/webhooks")).body.webhooks[0].id;
    await page.click(`#webhooksBody [data-act=test-webhook][data-id="${whId}"]`);
    await page.waitForSelector("#webhooksMsg.ok");
    check(webhookHits.some((h) => h.event === "webhook.test"), "webhook receiver observed signed webhook.test delivery");
    await page.click(`#webhooksBody [data-act=delete-webhook][data-id="${whId}"]`);
    await page.waitForSelector("#confirmDlg[open]");
    await page.click("#confirmOk");
    await page.waitForSelector("#webhooksMsg.ok");
    check((await call("GET", "/admin/webhooks")).body.webhooks.length === 0, "over HTTP: deleted webhook removed");

    await page.fill("#auditFilter", "owner_token.created");
    const auditText = await page.locator("#auditBody").innerText();
    check(/owner_token\.created/.test(auditText), "Audit Log shows filtered owner_token.created event");
    await page.fill("#auditFilter", "");
    const diagBtn = page.locator("#diagBtn");
    check(await diagBtn.isVisible(), "Diagnostics download button is visible");
    const diagRes = await call("GET", "/admin/diagnostics");
    check(diagRes.status === 200 && diagRes.body.integrity?.ok === true, "GET /admin/diagnostics returns healthy SQLite integrity");
    const diagStr = JSON.stringify(diagRes.body);
    check(!diagStr.includes(ADMIN) && !diagStr.includes(SHARED_HOST_CODE), "GET /admin/diagnostics redacts secrets");
    await assertNoOverflow("Email & Diagnostics");

    /* ── layout ────────────────────────────────────────────────────────────── */
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 0, `no horizontal page scroll at a 1000 px window (overflow ${overflow}px)`);
    check(pageErrors.length === 0, `no page errors${pageErrors.length ? ": " + pageErrors.join(" | ") : ""}`);
    return { ok: true, steps };
  } catch (e) {
    return { ok: false, steps, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await browser.close();
    await server.close();
    await relay.close();
    webhookSrv.closeAllConnections?.();
    await new Promise((r) => webhookSrv.close(r));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/* ── main ──────────────────────────────────────────────────────────────────── */

const shot = typeof args.shot === "string" ? resolve(args.shot) : join(tmpdir(), "admin-console.png");
if (args.mutate) {
  const r = await run({ mutation: args.mutate, headed: !!args.headed });
  console.log(r.ok ? `mutation ${args.mutate}: SURVIVED (the probe did not notice)` : `mutation ${args.mutate}: caught — ${r.error}`);
  process.exit(r.ok ? 1 : 0);
}

console.log("admin console, as served:");
const clean = await run({ shot, headed: !!args.headed });
console.log(clean.ok ? `PASS — ${clean.steps.length} checks` : `FAIL — ${clean.error}`);
let failed = !clean.ok;

if (args.prove) {
  console.log("\nmutations (each must be caught):");
  for (const name of Object.keys(MUTATIONS)) {
    const r = await run({ mutation: name, log: () => {} });
    const caught = !r.ok;
    console.log(`  ${caught ? "caught  " : "SURVIVED"} ${name}${caught ? ` — ${r.error}` : ""}`);
    if (!caught) failed = true;
  }
}
process.exit(failed ? 1 : 0);
