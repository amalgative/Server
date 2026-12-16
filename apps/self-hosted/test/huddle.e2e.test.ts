/**
 * Create and join a Huddle — `docs/HUDDLE.md` §A3, §A11 step 3 — over REAL HTTP and
 * REAL WebSockets against a real self-hosted server.
 *
 * The step's gate, from the spec: **a wrong password never distinguishes "no such
 * code"; a ticket is admitted by a document room of the same Huddle and REFUSED by
 * another Huddle's room.** Plus the ones this step's own reading turned up:
 *
 * - ⚠⚠⚠ the server-wide join code must NOT open a Huddle's room — before this step any
 *   room without its own code accepted it, which would skip a Huddle's code, password and
 *   invite list entirely;
 * - a room that claims a Huddle's id with a malformed document id is refused, not
 *   treated as an ordinary room;
 * - the host is proven by the host KEY, never by typing the host's name;
 * - roles are enforced by BEHAVIOUR: a View attendee's markup is refused, a Markup
 *   attendee's reaches the others.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-tests";
const SERVER_CODE = "SERVERWIDE1";

function config(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
  return {
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true,
    joinCode: SERVER_CODE, adminToken: ADMIN, maxRooms: 0, maxMembersPerRoom: 50,
    tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
    ...over,
  };
}

/**
 * ⚠ Every socket a test opens, so the harness can TERMINATE them before closing the
 * server. Without this, an assertion that throws with a socket still open leaves
 * `server.close()` waiting on it forever — the first run of this file hung for ten
 * minutes on exactly that, reporting nothing.
 */
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; dataDir: string }) => Promise<void>, over: Partial<SelfHostedConfig> = {}): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-e2e-"));
  const server = await startSelfHostedServer(config(dataDir, over));
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url, dataDir });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

/** A minimal but real PDF header — the server checks the magic, not the whole file. */
const PDF = Buffer.from("%PDF-1.4\n% amalgative test document\n%%EOF\n", "latin1");

/** Add a document to a Huddle as its host. Step 4 made a document room need a real document. */
async function addDoc(http: string, huddleId: string, code: string, hostKey: string, docId: string): Promise<void> {
  const host = await post(`${http}/huddles/join`, { code, identity: "ann@x", hostKey });
  const r = await fetch(`${http}/huddles/${huddleId}/documents/${docId}?name=${docId}.pdf`, {
    method: "PUT", headers: { authorization: `Bearer ${host.body.ticket}` }, body: PDF,
  });
  assert.equal(r.status, 201, `could not add ${docId}: ${await r.text()}`);
}

/** Open a room with a token; resolve with the FIRST frame the server sends — welcome or error. */
function connect(wsUrl: string, room: string, token: string, clientId = "c1"): Promise<{ first: ServerMsg; ws: WebSocket; next: () => Promise<ServerMsg> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    openSockets.add(ws);
    const queue: ServerMsg[] = [];
    const waiters: ((m: ServerMsg) => void)[] = [];
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as ServerMsg;
      const w = waiters.shift();
      if (w) w(m);
      else queue.push(m);
    });
    const next = () =>
      new Promise<ServerMsg>((res, rej) => {
        const q = queue.shift();
        if (q) return res(q);
        const timer = setTimeout(() => rej(new Error("timeout")), 2000);
        waiters.push((m) => { clearTimeout(timer); res(m); });
      });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room, clientId, token, presence: { name: clientId, color: "#08f" } }));
      next().then((first) => resolve({ first, ws, next }), reject);
    });
  });
}

/**
 * A VALID markup — the shape `e2e.test.ts` uses. ⚠ The first version of this helper was
 * missing required fields, so a View attendee's op was refused as `bad_message` BEFORE
 * the role check ran: a refusal for the wrong reason, which an assertion that only
 * checked "an error came back" would have passed. The test now asserts the reason.
 */
const put = (docId: string, id: string, author: string): MarkupOp => {
  const ts = Date.now();
  return {
    kind: "put", docId, ts, author,
    markup: {
      id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1,
      fillColor: null, fillOpacity: 1, lineStyle: "solid", author, createdAt: ts, subject: "Rect", x: 0, y: 0, width: 5, height: 5,
    } as Markup,
  };
};

test("⚠⚠⚠ THE GATE: a ticket opens its own Huddle's rooms and is REFUSED by another Huddle's", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const a = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    const b = await post(`${http}/huddles`, { title: "B", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    await addDoc(http, a.body.huddleId, a.body.code, a.body.hostKey, "sheet-1");
    const joinA = await post(`${http}/huddles/join`, { code: a.body.code, identity: "bo@x" });
    assert.equal(joinA.status, 200, JSON.stringify(joinA.body));

    const own = await connect(ws, `doc:${a.body.huddleId}/sheet-1`, joinA.body.ticket);
    assert.equal(own.first.t, "welcome", `its own document room refused it: ${JSON.stringify(own.first)}`);
    own.ws.close();
    const ctl = await connect(ws, `project:${a.body.huddleId}`, joinA.body.ticket);
    assert.equal(ctl.first.t, "welcome", "its own control room refused it");
    ctl.ws.close();

    const other = await connect(ws, `doc:${b.body.huddleId}/sheet-1`, joinA.body.ticket);
    assert.equal(other.first.t, "error", "⚠⚠⚠ a ticket for Huddle A opened Huddle B's document");
    assert.match(JSON.stringify(other.first), /different Huddle/);
    other.ws.close();
  });
});

test("⚠⚠⚠ the SERVER's join code cannot open a Huddle's room — only a Huddle ticket can", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    /* The control, so a refusal below cannot be an unreachable server: the server code
       still opens an ORDINARY room exactly as it always has. */
    const ordinary = await connect(ws, "doc:p/d1", SERVER_CODE);
    assert.equal(ordinary.first.t, "welcome", "the control failed — the server code no longer opens an ordinary room");
    ordinary.ws.close();
    for (const room of [`doc:${h.body.huddleId}/sheet-1`, `project:${h.body.huddleId}`]) {
      const c = await connect(ws, room, SERVER_CODE);
      assert.equal(c.first.t, "error", `⚠⚠⚠ the server-wide join code opened ${room}`);
      c.ws.close();
    }
  });
});

test("⚠⚠ a room claiming a Huddle's id with a malformed document id is refused, not treated as ordinary", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    const j = await post(`${http}/huddles/join`, { code: h.body.code, identity: "bo@x" });
    for (const token of [SERVER_CODE, j.body.ticket]) {
      const c = await connect(ws, `doc:${h.body.huddleId}/bad id!`, token);
      assert.equal(c.first.t, "error", `a malformed room inside a Huddle was admitted with ${token === SERVER_CODE ? "the server code" : "a valid ticket"}`);
      c.ws.close();
    }
  });
});

test("⚠⚠⚠ a code that matches nothing and a wrong password never give away which is which", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open", password: "hunter22" }, { authorization: `Bearer ${ADMIN}` });
    const noSuch = await post(`${http}/huddles/join`, { code: "ZZZZ-ZZZZ-ZZZZ", identity: "x@x" });
    const noSuchWithPw = await post(`${http}/huddles/join`, { code: "ZZZZ-ZZZZ-ZZZZ", identity: "x@x", password: "hunter22" });
    /* A wrong code answers the same whether or not a password was supplied — it never
       reaches the password check, so it cannot be used to test passwords. */
    assert.deepEqual([noSuch.status, noSuch.body], [401, { reason: "bad-code" }]);
    assert.deepEqual([noSuchWithPw.status, noSuchWithPw.body], [401, { reason: "bad-code" }]);
    /* Only the RIGHT code learns there is a password at all. */
    assert.deepEqual((await post(`${http}/huddles/join`, { code: h.body.code, identity: "x@x" })).body, { reason: "password-required" });
    assert.deepEqual((await post(`${http}/huddles/join`, { code: h.body.code, identity: "x@x", password: "nope" })).body, { reason: "password-wrong" });
    assert.equal((await post(`${http}/huddles/join`, { code: h.body.code, identity: "x@x", password: "hunter22" })).status, 200);
    /* A code read aloud or pasted with spaces is still the code. */
    const spaced = String(h.body.code).toLowerCase().replace(/-/g, " ");
    assert.equal((await post(`${http}/huddles/join`, { code: spaced, identity: "x@x", password: "hunter22" })).status, 200, "a correctly typed code in lower case with spaces was refused");
  });
});

test("⚠⚠ who may create: the admin, the shared host code, or an admin-added host with their OWN code", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const refused = await post(`${http}/huddles`, { title: "x", identity: "eve@x" });
    assert.deepEqual([refused.status, refused.body], [403, { reason: "not-a-host" }], "anyone could create a Huddle");
    assert.equal((await post(`${http}/huddles`, { title: "x", identity: "eve@x", hostCode: "SHARED-HOST-CODE" })).status, 201, "the shared host code was refused");
    assert.equal((await post(`${http}/huddles`, { title: "x", identity: "eve@x", hostCode: "WRONG" })).status, 403);

    /* Owner, 2026-09-23: anyone the admin ADDS may create — proving it with their own code. */
    const added = await post(`${http}/admin/huddle-hosts`, { identity: "Cy@X" }, { authorization: `Bearer ${ADMIN}` });
    assert.equal(added.status, 201);
    assert.match(added.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal((await post(`${http}/huddles`, { title: "x", identity: "cy@x", hostCode: added.body.code })).status, 201, "an added host was refused with their own code");
    /* ⚠ The code is bound to THAT person: someone else presenting it is refused. */
    assert.equal((await post(`${http}/huddles`, { title: "x", identity: "eve@x", hostCode: added.body.code })).status, 403, "⚠⚠ a personal host code worked for somebody else");
    /* And the admin listing never shows a hash. */
    const list = (await (await fetch(`${http}/admin/huddle-hosts`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as { hosts: Record<string, unknown>[] };
    assert.equal(list.hosts.length, 1, "the added host is not listed");
    assert.deepEqual(Object.keys(list.hosts[0]!).sort(), ["addedAt", "addedBy", "identity"]);
  }, { hostCode: "SHARED-HOST-CODE" });
});

test("⚠⚠ the host is proven by the host KEY — typing the host's name gets you nothing extra", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "invite" }, { authorization: `Bearer ${ADMIN}` });
    const asHost = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
    assert.equal(asHost.body.role, "host");
    /* The host's NAME, without the key, in an invite-only Huddle nobody invited them to: */
    const impostor = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x" });
    assert.deepEqual([impostor.status, impostor.body], [401, { reason: "not-invited" }], "⚠⚠ typing the host's name made someone the host");
    assert.equal((await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: "forged" })).status, 401);
  });
});

test("invite mode admits the invited at their role; open mode admits anyone at the host's default", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const inv = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "invite" }, { authorization: `Bearer ${ADMIN}` });
    /* No invite API yet (a later step), so the invite goes in through the store the server uses. */
    const side = new SqliteStore(join(dataDir, "rooms.db"));
    await side.putHuddleInvite({ huddleId: inv.body.huddleId, email: "bo@x", role: "view", invitedAt: Date.now() });
    await side.close();
    const bo = await post(`${http}/huddles/join`, { code: inv.body.code, identity: "  BO@X " });
    assert.equal(bo.body.role, "view", "an invited address, differently cased and spaced, did not match its invite");
    assert.equal(bo.body.verified, false, "⚠ a self-hosted identity with no mail configured is a CLAIM and must say so");
    assert.equal((await post(`${http}/huddles/join`, { code: inv.body.code, identity: "stranger@x" })).body.reason, "not-invited");

    const open = await post(`${http}/huddles`, { title: "B", identity: "ann@x", mode: "open", openRole: "view" }, { authorization: `Bearer ${ADMIN}` });
    assert.equal((await post(`${http}/huddles/join`, { code: open.body.code, identity: "anyone@x" })).body.role, "view");
  });
});

test("⚠⚠ roles by BEHAVIOUR: a View attendee's markup is refused; a Markup attendee's reaches the others", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open", openRole: "view" }, { authorization: `Bearer ${ADMIN}` });
    await addDoc(http, h.body.huddleId, h.body.code, h.body.hostKey, "sheet-1");
    const host = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
    const viewer = await post(`${http}/huddles/join`, { code: h.body.code, identity: "vi@x" });
    const room = `doc:${h.body.huddleId}/sheet-1`;
    const H = await connect(ws, room, host.body.ticket, "host");
    const V = await connect(ws, room, viewer.body.ticket, "viewer");
    assert.equal(H.first.t, "welcome");
    assert.equal(V.first.t, "welcome");

    V.ws.send(JSON.stringify({ t: "op", ops: [put("sheet-1", "m-v", "vi@x")] }));
    let refusal: ServerMsg;
    do refusal = await V.next(); while (refusal.t !== "error");
    assert.match(JSON.stringify(refusal), /read-only/, `⚠⚠ a View attendee's markup was not refused as read-only — got ${JSON.stringify(refusal)}`);

    H.ws.send(JSON.stringify({ t: "op", ops: [put("sheet-1", "m-h", "ann@x")] }));
    let seen: ServerMsg;
    do seen = await V.next(); while (seen.t !== "op");
    assert.match(JSON.stringify(seen), /m-h/, "the host's markup did not reach the viewer");
    H.ws.close();
    V.ws.close();
  });
});

test("⚠ a forged, expired or foreign ticket opens nothing", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    const room = `doc:${h.body.huddleId}/sheet-1`;
    const j = await post(`${http}/huddles/join`, { code: h.body.code, identity: "bo@x" });
    const [body, sig] = String(j.body.ticket).split(".");
    /* Re-encode the claims as HOST with the original signature: the body changed, the sig did not. */
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString());
    const forged = `${Buffer.from(JSON.stringify({ ...claims, role: "host" })).toString("base64url")}.${sig}`;
    for (const [label, token] of [["forged", forged], ["empty", ""], ["garbage", "not.a.ticket"]] as const) {
      const c = await connect(ws, room, token);
      assert.equal(c.first.t, "error", `a ${label} ticket was admitted`);
      c.ws.close();
    }
  });
});

test("the ticket secret is persisted owner-only, so tickets and codes survive a restart", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-restart-"));
  /* ⚠ The server is closed in `finally`, not after the assertion. The first version closed
     it only on success, so a failing assertion left it listening and the test runner could
     never exit — a mutation run hung for forty minutes on exactly that. */
  let s: Awaited<ReturnType<typeof startSelfHostedServer>> | undefined;
  try {
    s = await startSelfHostedServer(config(dataDir));
    const http1 = s.url.replace(/^ws/, "http");
    const h = await post(`${http1}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    await s.close();
    s = undefined;
    assert.equal(statSync(join(dataDir, "huddle.secret")).mode & 0o777, 0o600, "the secret is readable by others");
    s = await startSelfHostedServer(config(dataDir));
    const http2 = s.url.replace(/^ws/, "http");
    const j = await post(`${http2}/huddles/join`, { code: h.body.code, identity: "bo@x" });
    assert.equal(j.status, 200, "⚠ after a restart the Huddle's own code no longer works — the lookup secret was regenerated");
  } finally {
    await s?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("⚠⚠ the server runs the retention sweeper: a Huddle past its date is purged at boot", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-sweep-"));
  let s: Awaited<ReturnType<typeof startSelfHostedServer>> | undefined;
  try {
    s = await startSelfHostedServer(config(dataDir));
    const http1 = s.url.replace(/^ws/, "http");
    const h = await post(`${http1}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    await s.close();
    s = undefined;
    /* Finished, with a date already past — what a host's finish plus 30 quiet days leaves. */
    const db = new SqliteStore(join(dataDir, "rooms.db"));
    const rec = (await db.getHuddle(h.body.huddleId))!;
    await db.updateHuddle({ ...rec, state: "finished", purgeAt: Date.now() - 1000 });
    await db.close();
    s = await startSelfHostedServer(config(dataDir));
    const http2 = s.url.replace(/^ws/, "http");
    /* The boot sweep is asynchronous; give it a moment rather than racing it. */
    let j: { status: number; body: any } = { status: 0, body: null };
    for (let i = 0; i < 40 && j.status !== 410; i++) {
      j = await post(`${http2}/huddles/join`, { code: h.body.code, identity: "bo@x" });
      if (j.status !== 410) await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(j.status, 410, "⚠⚠ a Huddle past its retention date was never purged — the sweeper is not running in the server");
  } finally {
    await s?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/** A markup op with an EXPLICIT stamp — to replay an offline client's queued edit. */
const stamped = (kind: "put" | "delete", docId: string, id: string, author: string, ts: number): MarkupOp =>
  kind === "delete"
    ? { kind: "delete", docId, id, ts, author }
    : { ...put(docId, id, author), ts };

test("⚠⚠⚠ §C3: a deletion in a Huddle survives a RESTART and an age — a queued old edit cannot bring the markup back", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-tomb-"));
  let s: Awaited<ReturnType<typeof startSelfHostedServer>> | undefined;
  const realNow = Date.now;
  try {
    s = await startSelfHostedServer(config(dataDir));
    let http = s.url.replace(/^ws/, "http");
    const h = await post(`${http}/huddles`, { title: "A", identity: "ann@x", mode: "open" }, { authorization: `Bearer ${ADMIN}` });
    await addDoc(http, h.body.huddleId, h.body.code, h.body.hostKey, "a-101");
    const room = `doc:${h.body.huddleId}/a-101`;
    const ticket = async () => (await post(`${http}/huddles/join`, { code: h.body.code, identity: "bo@x" })).body.ticket as string;

    const A = await connect(s.url, room, await ticket(), "A");
    const base = Date.now();
    A.ws.send(JSON.stringify({ t: "op", ops: [stamped("put", "a-101", "m-1", "bo@x", base)] }));
    A.ws.send(JSON.stringify({ t: "op", ops: [stamped("delete", "a-101", "m-1", "cy@x", base + 100)] }));
    await new Promise((r) => setTimeout(r, 200));
    A.ws.close();
    await s.close();
    s = undefined;

    s = await startSelfHostedServer(config(dataDir));
    http = s.url.replace(/^ws/, "http");
    /* A year passes: the sweep runs on the room, and must not forget the deletion. */
    const B = await connect(s.url, room, await ticket(), "B");
    Date.now = () => realNow() + 365 * 86_400_000;
    for (const id of [room]) {
      const r = await s.manager.get(id);
      assert.equal(r.sweep(), 0, "⚠⚠⚠ a Huddle room swept a tombstone — the server does not mark Huddle rooms as never-sweep");
    }
    Date.now = realNow;
    /* The offline client's queued edit, stamped BEFORE the delete. */
    B.ws.send(JSON.stringify({ t: "op", ops: [stamped("put", "a-101", "m-1", "bo@x", base + 50)] }));
    await new Promise((r) => setTimeout(r, 200));
    const C = await connect(s.url, room, await ticket(), "C");
    assert.equal(C.first.t, "welcome");
    assert.ok(!JSON.stringify(C.first).includes("m-1"), "⚠⚠⚠ a restart forgot a deletion, and a late put resurrected the markup");
  } finally {
    Date.now = realNow;
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("⚠⚠ §A3.4: the ADMIN re-issues a lost host key — the old one stops making anyone the host", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await post(`${http}/huddles`, { title: "Lost key", identity: "ann@x", mode: "open", openRole: "view" }, { authorization: `Bearer ${ADMIN}` });
    const list = await fetch(`${http}/admin/huddles`, { headers: { authorization: `Bearer ${ADMIN}` } });
    const listed = (await list.json()) as { huddles: { huddleId: string; title: string }[] };
    assert.ok(listed.huddles.some((x) => x.huddleId === h.body.huddleId && x.title === "Lost key"));
    assert.ok(!JSON.stringify(listed).match(/scrypt|hash/i), "⚠⚠ the admin listing carries a secret's hash");

    assert.equal((await fetch(`${http}/admin/huddles`)).status, 401);
    assert.equal((await post(`${http}/admin/huddles/${h.body.huddleId}/rekey`, {})).status, 401, "⚠⚠⚠ anyone could re-key a Huddle and become its host");
    const re = await post(`${http}/admin/huddles/${h.body.huddleId}/rekey`, {}, { authorization: `Bearer ${ADMIN}` });
    assert.equal(re.status, 200);
    assert.notEqual(re.body.hostKey, h.body.hostKey);

    const old = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
    assert.equal(old.body.role, "view", "⚠⚠ the LOST key still made someone the host after a re-key");
    const fresh = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: re.body.hostKey });
    assert.equal(fresh.body.role, "host");
    assert.equal((await post(`${http}/admin/huddles/h-aaaaaaaaaaaaaaaa/rekey`, {}, { authorization: `Bearer ${ADMIN}` })).status, 404);
  });
});

test("⚠ the CORS preflight for /huddles names POST — or the desktop app sees 'Failed to fetch'", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const r = await fetch(`${http}/huddles/join`, { method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "POST" } });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    /* ⚠ Assert the METHOD — the /admin preflight once passed its test while omitting PUT. */
    assert.match(r.headers.get("access-control-allow-methods") ?? "", /\bPOST\b/);
  });
});
