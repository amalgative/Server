/**
 * Documents in a Huddle — `docs/HUDDLE.md` §A6, §A11 step 4 — over real HTTP and real
 * WebSockets against a real self-hosted server.
 *
 * The step's gate, from the spec: **a 300 MB upload is refused at the cap WITHOUT
 * buffering; `locked` refuses ops with `document_locked` on a LIVE connection.** Plus:
 * a document room needs a real document, a removed document is invisible below Manage,
 * a file that is not a PDF is refused here rather than on every attendee's screen, and a
 * drawing two Huddles share is stored once.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { connect as tcpConnect } from "node:net";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { DRAFT_TRUNK, PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const PDF_HASH = createHash("sha256").update(PDF).digest("hex");

const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; dataDir: string }) => Promise<void>, over: Partial<SelfHostedConfig> = {}): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-docs-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
    ...over,
  });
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

/** A Huddle, its host's ticket, and a way to join others. */
async function huddle(http: string, opts: { mode?: "open" | "invite"; openRole?: "view" | "markup" } = {}) {
  const h = await post(`${http}/huddles`, { title: "Review", identity: "ann@x", mode: opts.mode ?? "open", openRole: opts.openRole ?? "markup" }, { authorization: `Bearer ${ADMIN}` });
  assert.equal(h.status, 201);
  const host = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
  return {
    id: h.body.huddleId as string,
    code: h.body.code as string,
    hostTicket: host.body.ticket as string,
    join: async (identity: string) => (await post(`${http}/huddles/join`, { code: h.body.code, identity })).body.ticket as string,
  };
}

const upload = (http: string, huddleId: string, docId: string, ticket: string, body: Buffer = PDF) =>
  fetch(`${http}/huddles/${huddleId}/documents/${docId}?name=${docId}.pdf`, { method: "PUT", headers: { authorization: `Bearer ${ticket}` }, body });

function connect(wsUrl: string, room: string, token: string, clientId: string) {
  return new Promise<{ first: ServerMsg; ws: WebSocket; next: () => Promise<ServerMsg> }>((resolve, reject) => {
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

const put = (docId: string, id: string, author: string): MarkupOp => {
  const ts = Date.now();
  return {
    kind: "put", docId, ts, author,
    markup: { id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null, fillOpacity: 1, lineStyle: "solid", author, createdAt: ts, subject: "Rect", x: 0, y: 0, width: 5, height: 5 } as Markup,
  };
};

/** The next frame of a given kind, skipping presence and the like. */
async function nextOf(c: { next: () => Promise<ServerMsg> }, t: string): Promise<ServerMsg> {
  for (let i = 0; i < 20; i++) {
    const m = await c.next();
    if (m.t === t) return m;
  }
  throw new Error(`no ${t} frame`);
}

test("a document round-trips: the host adds it, an attendee fetches the same bytes, and ETag saves a re-download", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    const added = await upload(http, h.id, "a-101", h.hostTicket);
    assert.equal(added.status, 201);
    assert.deepEqual(await added.json(), { docId: "a-101", name: "a-101.pdf", pdfHash: PDF_HASH, bytes: PDF.length });

    const viewer = await h.join("vi@x");
    const got = await fetch(`${http}/huddles/${h.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${viewer}` } });
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "application/pdf");
    assert.equal(got.headers.get("etag"), `"${PDF_HASH}"`);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PDF, "the attendee got different bytes from the ones the host added");
    const again = await fetch(`${http}/huddles/${h.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${viewer}`, "if-none-match": `"${PDF_HASH}"` } });
    assert.equal(again.status, 304, "a client that already has the file downloaded it again");

    /* The join response lists it, so an attendee knows what to fetch. */
    const joined = await post(`${http}/huddles/join`, { code: h.code, identity: "late@x" });
    assert.deepEqual(joined.body.documents.map((d: { docId: string }) => d.docId), ["a-101"]);
  });
});

test("⚠⚠ only Manage and the host add documents — and what is added must be a PDF, once", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const h = await huddle(http, { mode: "invite" });
    const side = new SqliteStore(join(dataDir, "rooms.db"));
    await side.putHuddleInvite({ huddleId: h.id, email: "mk@x", role: "markup", invitedAt: Date.now() });
    await side.putHuddleInvite({ huddleId: h.id, email: "mg@x", role: "manage", invitedAt: Date.now() });
    await side.close();
    const markup = await h.join("mk@x");
    const manage = await h.join("mg@x");
    assert.equal((await upload(http, h.id, "a-101", markup)).status, 403, "⚠ a Markup attendee added a document");
    assert.equal((await upload(http, h.id, "a-101", manage)).status, 201, "Manage could not add a document");
    assert.equal((await upload(http, h.id, "a-101", manage)).status, 409, "a second upload to an existing id replaced it silently");
    assert.equal((await upload(http, h.id, "a-102", manage, Buffer.from("PK\u0003\u0004 a zip, not a pdf"))).status, 415);
    assert.equal((await upload(http, h.id, "a-103", "not-a-ticket")).status, 401);
  });
});

test("⚠⚠⚠ THE GATE, part 1: an oversized upload is refused at the cap WITHOUT reading it all", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    const { hostname, port } = new URL(http);

    /* A DECLARED 300 MB, and NOT ONE BYTE of body sent: only a check of the header can
       answer this. ⚠ The first version of this test sent 4 MB of body, and the streaming
       cap below would have replied after 1 MB of it — so it passed with the header check
       deleted. Sending nothing is what makes it test the header. */
    const declared = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname, port, method: "PUT", path: `/huddles/${h.id}/documents/big?name=big.pdf`, headers: { authorization: `Bearer ${h.hostTicket}`, "content-length": String(300 * 1024 * 1024) } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
        req.destroy();
      });
      req.on("error", () => {}); // the server cuts the socket after replying — expected
      req.flushHeaders();
      setTimeout(() => reject(new Error("no reply to a declared-oversized upload with no body sent — the header was not checked")), 5_000);
    });
    assert.equal(declared, 413);

    /* An UNDECLARED (chunked) upload that crosses the 1 MB cap: cut off mid-stream. */
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname, port, method: "PUT", path: `/huddles/${h.id}/documents/big2?name=big2.pdf`, headers: { authorization: `Bearer ${h.hostTicket}`, "transfer-encoding": "chunked" } }, (res) => {
        resolve(res.statusCode ?? 0);
        res.resume();
        req.destroy();
      });
      req.on("error", () => {});
      const chunk = Buffer.alloc(256 * 1024, 0x20);
      let sent = 0;
      const pump = () => { if (!req.destroyed && sent < 8 * 1024 * 1024) { sent += chunk.length; req.write(chunk, pump); } else if (!req.destroyed) req.end(); };
      pump();
      setTimeout(() => reject(new Error("no reply to an oversized chunked upload")), 10_000);
    });
    assert.equal(chunked, 413);

    /* The server is still healthy and nothing was recorded for either attempt. */
    assert.equal((await fetch(`${http}/health`)).status, 200);
    const joined = await post(`${http}/huddles/join`, { code: h.code, identity: "x@x" });
    assert.deepEqual(joined.body.documents, [], "an oversized upload was recorded as a document");
  }, { maxPdfMb: 1 });
});

test("⚠⚠⚠ THE GATE, part 2: locking a document refuses markups on connections that are ALREADY live", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    assert.equal((await upload(http, h.id, "a-101", h.hostTicket)).status, 201);
    const room = `doc:${h.id}/a-101`;
    const A = await connect(ws, room, await h.join("aa@x"), "A");
    const B = await connect(ws, room, await h.join("bb@x"), "B");
    assert.equal(A.first.t, "welcome");
    assert.equal(B.first.t, "welcome");

    /* The control: before the lock, A's markup reaches B. */
    A.ws.send(JSON.stringify({ t: "op", ops: [put("a-101", "m-1", "aa@x")] }));
    assert.match(JSON.stringify(await nextOf(B, "op")), /m-1/);

    const locked = await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "locked" }, { authorization: `Bearer ${h.hostTicket}` });
    assert.equal(locked.status, 200);

    /* A has not reconnected. Its next markup must be refused, and it must stay connected. */
    A.ws.send(JSON.stringify({ t: "op", ops: [put("a-101", "m-2", "aa@x")] }));
    const refusal = await nextOf(A, "error");
    assert.match(JSON.stringify(refusal), /document_locked/, `⚠⚠⚠ a LIVE connection wrote into a locked document: ${JSON.stringify(refusal)}`);
    assert.equal((refusal as { fatal?: boolean }).fatal, false, "a lock disconnected the attendee instead of refusing the op");

    /* Unlock, and A writes again on the same connection. */
    await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "open" }, { authorization: `Bearer ${h.hostTicket}` });
    A.ws.send(JSON.stringify({ t: "op", ops: [put("a-101", "m-3", "aa@x")] }));
    assert.match(JSON.stringify(await nextOf(B, "op")), /m-3/, "after unlocking, a markup did not get through");
  });
});

test("⚠⚠ a document room must be a document of the Huddle; a removed one is invisible below Manage", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws, dataDir }) => {
    const h = await huddle(http);
    await upload(http, h.id, "a-101", h.hostTicket);
    const attendee = await h.join("mk@x");
    /* A document nobody added: refused, so no phantom sheet collects markups. */
    const phantom = await connect(ws, `doc:${h.id}/never-added`, attendee, "P");
    /* ⚠ The REASON, not just "an error": with the check removed the code CRASHES on the
       missing document, and a crash also comes back as an error frame. The first version
       of this assertion passed that mutant — a refusal for the wrong reason. */
    assert.match(JSON.stringify(phantom.first), /no such document/, `⚠⚠ a room for a document that does not exist was not refused for that reason: ${JSON.stringify(phantom.first)}`);

    await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "removed" }, { authorization: `Bearer ${h.hostTicket}` });
    assert.equal((await connect(ws, `doc:${h.id}/a-101`, attendee, "M")).first.t, "error", "a Markup attendee opened a REMOVED document");
    assert.equal((await fetch(`${http}/huddles/${h.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${attendee}` } })).status, 404);
    assert.deepEqual((await post(`${http}/huddles/join`, { code: h.code, identity: "mk@x" })).body.documents, [], "a removed document was listed to a Markup attendee");

    /* ⚠ Removed is not deleted: the host still sees and opens it, and can restore it. */
    assert.equal((await connect(ws, `doc:${h.id}/a-101`, h.hostTicket, "H")).first.t, "welcome");
    assert.equal((await fetch(`${http}/huddles/${h.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${h.hostTicket}` } })).status, 200);
    void dataDir;
  });
});

test("the control room carries no markups, and a Markup attendee cannot change a document's status", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await upload(http, h.id, "a-101", h.hostTicket);
    const attendee = await h.join("mk@x");
    const ctl = await connect(ws, `project:${h.id}`, attendee, "C");
    assert.equal(ctl.first.t, "welcome");
    ctl.ws.send(JSON.stringify({ t: "op", ops: [put("a-101", "m-c", "mk@x")] }));
    assert.match(JSON.stringify(await nextOf(ctl, "error")), /control room/);
    assert.equal((await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "locked" }, { authorization: `Bearer ${attendee}` })).status, 403);
    assert.equal((await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "archived" }, { authorization: `Bearer ${h.hostTicket}` })).status, 400);
  });
});

test("⚠ one drawing in two Huddles is stored ONCE, and a ticket for one cannot fetch the other's", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const a = await huddle(http);
    const b = await huddle(http);
    await upload(http, a.id, "a-101", a.hostTicket);
    await upload(http, b.id, "a-101", b.hostTicket);
    const side = new SqliteStore(join(dataDir, "rooms.db"));
    assert.equal(await side.pdfReferences(PDF_HASH), 2, "the shared drawing is not counted twice");
    await side.close();
    assert.equal((await fetch(`${http}/huddles/${b.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${a.hostTicket}` } })).status, 403, "⚠ Huddle A's ticket fetched Huddle B's document");
  });
});

test("⚠ the /huddles preflight names PUT and GET, which document upload and fetch use", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const r = await fetch(`${http}/huddles/h-aaaaaaaaaaaaaaaa/documents/a-101`, { method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "PUT" } });
    assert.equal(r.status, 204);
    const methods = r.headers.get("access-control-allow-methods") ?? "";
    assert.match(methods, /\bPUT\b/);
    assert.match(methods, /\bGET\b/);
  });
});

test("⚠⚠ the /huddles preflight allows IF-NONE-MATCH, and a response EXPOSES its etag — or a webview can do neither", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pre = await fetch(`${http}/huddles/h-aaaaaaaaaaaaaaaa/documents/a-101/pdf`, {
      method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "GET", "access-control-request-headers": "authorization, if-none-match" },
    });
    assert.equal(pre.status, 204);
    const allowed = (pre.headers.get("access-control-allow-headers") ?? "").split(",").map((x) => x.trim().toLowerCase());
    assert.ok(allowed.includes("if-none-match"), `⚠⚠ a cross-origin If-None-Match is refused at the preflight — allowed: ${allowed.join(", ")}`);
    assert.ok(allowed.includes("authorization"));
    const h = await huddle(http);
    await upload(http, h.id, "a-101", h.hostTicket);
    const got = await fetch(`${http}/huddles/${h.id}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${h.hostTicket}`, origin: "tauri://localhost" } });
    assert.equal(got.status, 200);
    const exposed = (got.headers.get("access-control-expose-headers") ?? "").split(",").map((x) => x.trim().toLowerCase());
    assert.ok(exposed.includes("etag"), "⚠⚠ etag is not exposed — a webview reads it as null and the content check compares against nothing");
  });
});

test("⚠⚠ after refusing an oversized upload the server keeps the connection OPEN — so the refusal can be read", { timeout: 30_000 }, async () => {
  /*
   * Hanging up straight after the 413 makes the uploader's next write fail with EPIPE, and
   * an HTTP client that hits EPIPE mid-body never reads the response: the person sees
   * "connection reset", not "too large". Seen in this file's own chunked test — but only
   * when the race went that way, so a mutation that restored the hang-up SURVIVED once.
   * This checks the property directly and without a race: a raw socket sends an oversized
   * chunked body, reads the 413, and the server must NOT end the connection immediately.
   */
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    const { hostname, port } = new URL(http);
    const result = await new Promise<{ status: string; endedWithinMs: number | null }>((resolve, reject) => {
      const sock = tcpConnect(Number(port), hostname);
      let buf = "";
      let gotAt = 0;
      let endedAt: number | null = null;
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        if (!gotAt && buf.includes("\r\n\r\n")) gotAt = Date.now();
      });
      sock.on("end", () => { endedAt = Date.now(); });
      sock.on("error", () => {});
      sock.on("connect", () => {
        sock.write(`PUT /huddles/${h.id}/documents/big?name=big.pdf HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${h.hostTicket}\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const chunk = Buffer.alloc(512 * 1024, 0x20);
        for (let i = 0; i < 4; i++) sock.write(`${chunk.length.toString(16)}\r\n`), sock.write(chunk), sock.write("\r\n");
      });
      /* Look 500 ms after the response arrived: an immediate hang-up would be well inside that. */
      const check = setInterval(() => {
        if (gotAt && Date.now() - gotAt >= 500) {
          clearInterval(check);
          resolve({ status: buf.split("\r\n")[0] ?? "", endedWithinMs: endedAt === null ? null : endedAt - gotAt });
          sock.destroy();
        }
      }, 20);
      setTimeout(() => { clearInterval(check); reject(new Error(`no response — got ${JSON.stringify(buf.slice(0, 80))}`)); }, 8000);
    });
    assert.match(result.status, / 413 /, `expected 413, got ${result.status}`);
    assert.equal(result.endedWithinMs, null, `⚠⚠ the server hung up ${result.endedWithinMs} ms after the 413 — an uploader still sending would get EPIPE and never read it`);
  }, { maxPdfMb: 1 });
});

test("⚠⚠ a Huddle document room takes MARKUPS ONLY — Draft geometry, sheet rows and comments are refused by the gate", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws, dataDir }) => {
    const h = await huddle(http);
    assert.equal((await upload(http, h.id, "a-101", h.hostTicket)).status, 201);
    const room = `doc:${h.id}/a-101`;
    const A = await connect(ws, room, await h.join("aa@x"), "A");
    assert.equal(A.first.t, "welcome");

    /* ⚠⚠⚠ The one that was OPEN: Draft's frames check only the coarse role, which a Markup
       attendee passes — so Draft geometry was persisted into a Huddle document, locked or
       not, finished or not. Refused as `draftRefused` (that path's rule), never applied. */
    A.ws.send(JSON.stringify({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [{ label: "Move", time: 0, author: "aa@x", before: [], after: [{ id: "w", type: "line", a: { x: 1, y: 0 } }] }] }));
    const pushed = await nextOf(A, "draftRefused");
    assert.equal((pushed as { reason: string }).reason, "unauthorized", `⚠⚠⚠ Draft geometry went into a Huddle document: ${JSON.stringify(pushed)}`);
    A.ws.send(JSON.stringify({ t: "draftBranch", name: "mine", from: DRAFT_TRUNK, forkSeq: 0 }));
    assert.equal(((await nextOf(A, "draftRefused")) as { reason: string }).reason, "unauthorized");

    /* Sheet rows and comments: already refused by the missing grant, now refused by the
       gate first — with the reason that is actually true. */
    A.ws.send(JSON.stringify({ t: "sheetOp", ops: [{ kind: "row", sheetId: "s1", rowId: "r1", parentId: null, order: "m", ts: 1, author: "aa@x" }] }));
    assert.match(JSON.stringify(await nextOf(A, "error")), /markups only/);
    A.ws.send(JSON.stringify({ t: "commentOp", ops: [{ kind: "post", commentId: "c1", stamp: { ts: 1, author: "aa@x" }, rowId: null, parentId: null, author: "aa@x", at: 1, body: "x" }] }));
    assert.match(JSON.stringify(await nextOf(A, "error")), /markups only/);

    /* And a markup still goes through — the control. */
    A.ws.send(JSON.stringify({ t: "op", ops: [put("a-101", "m-1", "aa@x")] }));
    await new Promise((r) => setTimeout(r, 200));
    A.ws.close();
    await new Promise((r) => setTimeout(r, 200));
    const probe = new SqliteStore(join(dataDir, "rooms.db"));
    try {
      assert.deepEqual(await probe.loadDraft(room), [], "⚠⚠⚠ Draft deltas were persisted into a Huddle document room");
    } finally {
      await probe.close();
    }
  });
});
