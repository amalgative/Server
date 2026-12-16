/**
 * §63.5's counts (Redline `spec.md` §63.5) — over real WebSockets against a real server.
 *
 * "The open Huddle: its documents (name, status, page count, how many markups, who is
 * looking at it), its people (… and what they are looking at)", and My Huddles' "how many
 * people are in it now".
 *
 * ⚠⚠ Every count here is checked against a SECOND instrument, never against the frame's own
 * arithmetic: the markup count against a fresh connection's `welcome` snapshot of the same
 * room (what the room itself says it holds), and — after a restart — against the stored
 * snapshot. A count that agreed only with itself would pass a server that counted
 * tombstones on both paths. ("Looking" is checked against the page each test connection
 * itself declared in its presence; there is no second instrument for that one here.)
 *
 * ⚠⚠ The privacy property is the one `stateFor` exists for: a removed document is hidden
 * below Manage, and so is its count, its viewers, and ANYBODY's `looking` at it — where
 * somebody is looking is a second path to the document's existence.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { HuddleStateFrameSchema, JoinHuddleResponseSchema, PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer, type ServerHandle } from "../src/server.ts";
import { COUNTS_MIN_INTERVAL_MS } from "../src/huddles.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const openSockets = new Set<WebSocket>();

type Doc = { docId: string; name: string; status: string; pages?: number; markups?: number; viewers?: string[] };
type Attendee = { name: string; role: string; looking?: { docId: string; page?: number } };
type State = { t: "huddleState"; documents: Doc[]; attendees: Attendee[] };

const start = (dataDir: string) => startSelfHostedServer({
  host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
  maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
});

async function withServer(fn: (s: { http: string; ws: string; dataDir: string; server: ServerHandle }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-counts-"));
  const server = await start(dataDir);
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url, dataDir, server });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function post(url: string, body: unknown, ticket?: string): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(ticket ? { authorization: `Bearer ${ticket}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

function client(wsUrl: string, room: string, token: string, clientId: string, page?: number) {
  const frames: ServerMsg[] = [];
  const at: number[] = [];
  const listeners = new Set<() => void>();
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("message", (d) => {
    frames.push(JSON.parse(d.toString()) as ServerMsg);
    at.push(Date.now());
    for (const l of listeners) l();
  });
  const presence = (p?: number, cursor?: { x: number; y: number }) => ({ name: clientId, color: "#08f", ...(p !== undefined ? { page: p } : {}), ...(cursor ? { cursor } : {}) });
  const opened = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room, clientId, token, presence: presence(page) }));
      res();
    });
  });
  const waitFor = <T = ServerMsg>(pred: (m: ServerMsg) => boolean, from = 0, ms = 3000) =>
    new Promise<T>((res, rej) => {
      const check = () => {
        const hit = frames.slice(from).find(pred);
        if (hit) { listeners.delete(check); clearTimeout(timer); res(hit as T); }
      };
      const timer = setTimeout(() => { listeners.delete(check); rej(new Error(`no matching frame; last: ${JSON.stringify(frames.slice(-2))}`)); }, ms);
      listeners.add(check);
      check();
    });
  const states = (from = 0) => frames.slice(from).filter((m) => (m as { t: string }).t === "huddleState") as unknown as State[];
  return {
    ws, frames, at, opened, waitFor, states,
    send: (m: unknown) => ws.send(JSON.stringify(m)),
    move: (p?: number, cursor?: { x: number; y: number }) => ws.send(JSON.stringify({ t: "presence", presence: presence(p, cursor) })),
    close: () => new Promise<void>((r) => { ws.once("close", () => r()); ws.close(); }),
  };
}

const rect = (docId: string, id: string, author: string): MarkupOp => {
  const ts = Date.now();
  return {
    kind: "put", docId, ts, author,
    markup: { id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null, fillOpacity: 1, lineStyle: "solid", author, createdAt: ts, subject: "Rect", x: 0, y: 0, width: 5, height: 5 } as Markup,
  };
};
const del = (docId: string, id: string, author: string): MarkupOp => ({ kind: "delete", docId, id, ts: Date.now() + 1, author }) as MarkupOp;

/** An open-mode Huddle (Markup by default) with two documents: a-101 (12 pages stated) and a-102 (none). */
async function huddle(http: string) {
  const h = await fetch(`${http}/huddles`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify({ title: "Level 3", identity: "ann@x.example", mode: "open", openRole: "markup" }),
  }).then((r) => r.json() as Promise<{ huddleId: string; code: string; hostKey: string }>);
  const hostJoin = await post(`${http}/huddles/join`, { code: h.code, identity: "ann@x.example", hostKey: h.hostKey });
  const host = hostJoin.body.ticket as string;
  const upload = (docId: string, q: string) => fetch(`${http}/huddles/${h.huddleId}/documents/${docId}?name=${docId}.pdf${q}`, { method: "PUT", headers: { authorization: `Bearer ${host}` }, body: PDF });
  assert.equal((await upload("a-101", "&pages=12")).status, 201);
  assert.equal((await upload("a-102", "")).status, 201);
  const base = `${http}/huddles/${h.huddleId}`;
  return {
    id: h.huddleId, code: h.code, hostKey: h.hostKey, host, base, upload,
    join: (identity: string, extra: object = {}) => post(`${http}/huddles/join`, { code: h.code, identity, ...extra }),
    ticket: async (identity: string) => {
      const j = await post(`${http}/huddles/join`, { code: h.code, identity });
      assert.equal(j.status, 200, `${identity} could not join: ${JSON.stringify(j.body)}`);
      return j.body.ticket as string;
    },
  };
}

const doc = (s: State, id: string) => s.documents.find((d) => d.docId === id);
const person = (s: State, name: string) => s.attendees.find((a) => a.name === name);
const isState = (m: ServerMsg) => (m as { t: string }).t === "huddleState";

/** The room's OWN answer: a fresh connection's welcome snapshot, counted. */
async function roomSays(ws: string, room: string, ticket: string, id: string): Promise<number> {
  const X = client(ws, room, ticket, id);
  await X.opened;
  const w = await X.waitFor<{ snapshot: { markups: Record<string, unknown[]> } }>((m) => m.t === "welcome");
  await X.close();
  return Object.values(w.snapshot.markups).reduce((n, l) => n + l.length, 0);
}

test("⚠⚠ §63.5 counts: markups (a deleted one does not count), pages, and who is looking — against the room's own answer", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const bo = await h.ticket("bo@x.example");
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    const B = client(ws, `project:${h.id}`, bo, "b1");
    await Promise.all([A.opened, B.opened]);
    await A.waitFor((m) => isState(m) && (m as unknown as State).attendees.length === 2);

    /* Bo opens A-101, on page 2 (0-based, as presence says it). */
    const BD = client(ws, `doc:${h.id}/a-101`, bo, "bd1", 2);
    await BD.opened;
    await BD.waitFor((m) => m.t === "welcome");
    BD.send({ t: "op", ops: [rect("a-101", "m1", "bo"), rect("a-101", "m2", "bo"), rect("a-101", "m3", "bo")] });
    BD.send({ t: "op", ops: [del("a-101", "m2", "bo")] });

    const s = await A.waitFor<State>((m) => isState(m) && doc(m as unknown as State, "a-101")?.markups === 2
      && person(m as unknown as State, "bo@x.example")?.looking?.page === 2);
    assert.equal(await roomSays(ws, `doc:${h.id}/a-101`, h.host, "x1"), 2, "the room itself does not hold 2 — the frame's count is its own invention");
    /* ⚠ The frame the server EMITS must satisfy the server's own strict schema — nothing
       validates on the way out, so a field added to the frame and not to the schema (or the
       reverse) would otherwise be found by Redline's drift test, a repo later. */
    HuddleStateFrameSchema.parse(s);
    assert.equal(doc(s, "a-101")?.pages, 12, "the uploader's page count is not carried");
    assert.equal(doc(s, "a-102")?.pages, undefined, "a page count nobody stated must stay absent, never 0 or a guess");
    assert.equal(doc(s, "a-102")?.markups, 0);
    assert.deepEqual(doc(s, "a-101")?.viewers, ["bo@x.example"]);
    assert.deepEqual(doc(s, "a-102")?.viewers, []);
    assert.deepEqual(person(s, "bo@x.example")?.looking, { docId: "a-101", page: 2 });
    assert.equal(person(s, "ann@x.example")?.looking, undefined, "Ann has nothing open — she is looking at nothing");

    /* A page change reaches the frame; a CURSOR move on the same page sends nothing. */
    let from = A.frames.length;
    BD.move(5);
    await A.waitFor((m) => isState(m) && person(m as unknown as State, "bo@x.example")?.looking?.page === 5, from);
    await new Promise((r) => setTimeout(r, COUNTS_MIN_INTERVAL_MS + 100));
    from = A.frames.length;
    for (let i = 0; i < 10; i++) BD.move(5, { x: i * 10, y: i });
    await new Promise((r) => setTimeout(r, COUNTS_MIN_INTERVAL_MS * 2));
    assert.equal(A.states(from).length, 0, "⚠ cursor moves on the same page each pushed a whole Huddle frame to everyone");

    /* Opening a second document and moving there moves "looking" — one document per person. */
    const BD2 = client(ws, `doc:${h.id}/a-102`, bo, "bd2", 0);
    await BD2.opened;
    const s2 = await A.waitFor<State>((m) => isState(m) && person(m as unknown as State, "bo@x.example")?.looking?.docId === "a-102", from);
    assert.deepEqual(doc(s2, "a-102")?.viewers, ["bo@x.example"]);
    assert.deepEqual(doc(s2, "a-101")?.viewers, [], "one person is counted as looking at two documents");

    /* Open but not in front (no page) is not looking; closing the room clears it. */
    from = A.frames.length;
    BD2.move(undefined);
    await A.waitFor((m) => isState(m) && person(m as unknown as State, "bo@x.example")?.looking?.docId === "a-101", from);
    from = A.frames.length;
    await BD.close();
    await A.waitFor((m) => isState(m) && person(m as unknown as State, "bo@x.example")?.looking === undefined && doc(m as unknown as State, "a-101")?.viewers?.length === 0, from);
  });
});

test("⚠⚠ a REMOVED document's count, viewers, and anyone's `looking` at it are hidden below Manage", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const bo = await h.ticket("bo@x.example");
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    const B = client(ws, `project:${h.id}`, bo, "b1");
    await Promise.all([A.opened, B.opened]);
    await B.waitFor((m) => isState(m) && (m as unknown as State).attendees.length === 2);

    /* The host puts markups in A-102, removes it, and keeps looking at it — Manage may open a removed document. */
    const AD = client(ws, `doc:${h.id}/a-102`, h.host, "ad1", 3);
    await AD.opened;
    await AD.waitFor((m) => m.t === "welcome");
    AD.send({ t: "op", ops: [rect("a-102", "r1", "ann"), rect("a-102", "r2", "ann")] });
    assert.equal((await post(`${h.base}/documents/a-102/update`, { status: "removed" }, h.host)).status, 200);

    /* The host's own frame shows it all — the control that the data exists to be hidden. */
    const hostView = await A.waitFor<State>((m) => isState(m) && doc(m as unknown as State, "a-102")?.status === "removed"
      && doc(m as unknown as State, "a-102")?.markups === 2 && person(m as unknown as State, "ann@x.example")?.looking?.docId === "a-102");
    assert.deepEqual(doc(hostView, "a-102")?.viewers, ["ann@x.example"]);

    /* Bo (Markup) must see NONE of it — not the document, not its count, not where Ann is. */
    const bs = await B.waitFor<State>((m) => isState(m) && !doc(m as unknown as State, "a-102") && person(m as unknown as State, "ann@x.example") !== undefined);
    assert.equal(person(bs, "ann@x.example")?.looking, undefined, "⚠⚠ a Markup attendee was told the host is looking at a document removed from their view");
    assert.ok(!JSON.stringify(bs).includes("a-102"), `⚠⚠ the removed document's id reached a Markup attendee: ${JSON.stringify(bs)}`);
    /* Every frame Bo has received since the removal, not just the one we waited for. */
    for (const f of B.states()) {
      if (!f.documents.some((d) => d.docId === "a-102")) assert.ok(!JSON.stringify(f).includes("a-102"), "a frame without the document still named it");
    }
  });
});

test("⚠ count changes are COALESCED — a burst of edits is a few frames, not one per batch, and the last one is right", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    await A.opened;
    await A.waitFor(isState);
    const AD = client(ws, `doc:${h.id}/a-101`, h.host, "ad1", 0);
    await AD.opened;
    await AD.waitFor((m) => m.t === "welcome");
    await A.waitFor((m) => isState(m) && doc(m as unknown as State, "a-101")?.viewers?.length === 1);
    await new Promise((r) => setTimeout(r, COUNTS_MIN_INTERVAL_MS + 100));

    const from = A.frames.length;
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      AD.send({ t: "op", ops: [rect("a-101", `b${i}-1`, "ann"), rect("a-101", `b${i}-2`, "ann")] });
      await new Promise((r) => setTimeout(r, 25));
    }
    await A.waitFor((m) => isState(m) && doc(m as unknown as State, "a-101")?.markups === 40, from, 5000);
    await new Promise((r) => setTimeout(r, COUNTS_MIN_INTERVAL_MS + 100));
    const burst = A.states(from);
    const span = Date.now() - t0;
    const ceiling = Math.ceil(span / COUNTS_MIN_INTERVAL_MS) + 1;
    assert.ok(burst.length >= 1 && burst.length <= ceiling, `⚠ ${burst.length} frames for 20 batches in ${span} ms — expected at most ${ceiling}`);
    assert.equal(burst.at(-1) && doc(burst.at(-1)!, "a-101")?.markups, 40, "the LAST frame of a burst must carry the final count");
    assert.equal(await roomSays(ws, `doc:${h.id}/a-101`, h.host, "x1"), 40);
  });
});

test("⚠ My Huddles' \"how many are in it now\": the join says how many OTHERS are connected — true at that instant only", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    assert.equal((await h.join("cy@x.example")).body.othersHere, 0, "an empty Huddle has nobody in it");
    const bo = await h.ticket("bo@x.example");
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    const A2 = client(ws, `project:${h.id}`, h.host, "a2");
    const B = client(ws, `project:${h.id}`, bo, "b1");
    await Promise.all([A.opened, A2.opened, B.opened]);
    await A.waitFor((m) => isState(m) && (m as unknown as State).attendees.length === 2);
    /* Two windows of Ann are one person. */
    const j = await h.join("cy@x.example");
    assert.equal(j.body.othersHere, 2);
    JoinHuddleResponseSchema.parse(j.body);
    /* The joiner is never counted as one of the others, even with a window already open. */
    assert.equal((await h.join("ann@x.example", { hostKey: h.hostKey })).body.othersHere, 1, "the joiner counted themselves");
    /* A refused join learns nothing. */
    const bad = await post(`${http}/huddles/join`, { code: "WRONG-CODE-HERE", identity: "zed@x.example" });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.othersHere, undefined);
  });
});

test("⚠ the count survives a restart — read from the STORED snapshot when nobody has the room open", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-counts-restart-"));
  let server = await start(dataDir);
  try {
    const http = server.url.replace(/^ws/, "http");
    const h = await huddle(http);
    const AD = client(server.url, `doc:${h.id}/a-101`, h.host, "ad1", 0);
    await AD.opened;
    await AD.waitFor((m) => m.t === "welcome");
    AD.send({ t: "op", ops: [rect("a-101", "k1", "ann"), rect("a-101", "k2", "ann"), rect("a-101", "k3", "ann")] });
    AD.send({ t: "op", ops: [del("a-101", "k1", "ann")] });
    await new Promise((r) => setTimeout(r, 200));
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();

    server = await start(dataDir);
    const ticket = (await post(`${server.url.replace(/^ws/, "http")}/huddles/join`, { code: h.code, identity: "ann@x.example", hostKey: h.hostKey })).body.ticket as string;
    const A = client(server.url, `project:${h.id}`, ticket, "a1");
    await A.opened;
    const s = await A.waitFor<State>(isState);
    assert.equal(doc(s, "a-101")?.markups, 2, "a room nobody has open reports a count its stored snapshot does not hold (a deleted markup counted, or none read)");
    assert.equal(doc(s, "a-101")?.pages, 12, "the stated page count did not survive a restart");
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a stated page count must be a whole number from 1 — a malformed one is refused, not dropped", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    for (const bad of ["0", "abc", "1.5", "-3", "1000001"]) {
      assert.equal((await h.upload(`bad-${bad.replace(/\W/g, "x")}`, `&pages=${bad}`)).status, 400, `pages=${bad} was accepted`);
    }
    const ok = await h.upload("a-103", "&pages=7");
    assert.equal(ok.status, 201);
    assert.equal(((await ok.json()) as { pages?: number }).pages, 7);
    const j = await h.join("cy@x.example");
    assert.equal(j.body.documents.find((d: { docId: string }) => d.docId === "a-103")?.pages, 7, "the join's document summary does not carry the stated count");
  });
});

test("⚠⚠ §63.5 \"the host\": the join reply and the live frame name the creator — even when the host is NOT connected", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);

    // The join reply, to someone who is not the host, with nobody connected at all.
    const j = await h.join("bo@x.example");
    assert.equal(j.status, 200);
    const reply = JoinHuddleResponseSchema.parse(j.body);
    assert.equal(reply.host, "ann@x.example", "the join reply names the Huddle's creator");
    assert.equal(reply.othersHere, 0, "the control: nobody is connected, so `attendees` could not have said it");

    // The live frame, to the same person, with the host still not connected.
    const B = client(ws, `project:${h.id}`, reply.ticket, "b1");
    await B.opened;
    const frame = HuddleStateFrameSchema.parse(await B.waitFor(isState));
    assert.equal(frame.host, "ann@x.example", "…and so does huddleState");
    assert.deepEqual(frame.attendees.filter((a) => a.role === "host"), [], "the control: the host is NOT among the connected — the name came from the record");

    // When the host connects, the frame's `host` and the proven host row agree.
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    await A.opened;
    const withHost = HuddleStateFrameSchema.parse(await B.waitFor((m) => isState(m) && (m as unknown as State).attendees.some((a) => a.role === "host"), 1));
    assert.equal(withHost.host, "ann@x.example");
    assert.equal(withHost.attendees.find((a) => a.role === "host")?.name, withHost.host, "the declared name and the proven host are the same person here");
    await Promise.all([A.close(), B.close()]);
  });
});

test("⚠⚠ a REFUSED join does not say who hosts the Huddle — not even with the right code", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    /* A Huddle WITH a password, so there are refusals that happen AFTER the Huddle has been
       found — the ones that have a host name in hand and must not hand it over. A wrong
       code finds no Huddle at all, so on its own it would prove nothing about that. */
    const made = await fetch(`${http}/huddles`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ title: "Level 3", identity: "ann@x.example", mode: "open", openRole: "markup", password: "the-password" }),
    }).then((r) => r.json() as Promise<{ code: string }>);

    const refusals: [string, object][] = [
      ["a wrong code", { code: "WRONG-CODE-0000", identity: "eve@x.example" }],
      ["the right code, no password", { code: made.code, identity: "eve@x.example" }],
      ["the right code, wrong password", { code: made.code, identity: "eve@x.example", password: "not-it" }],
    ];
    for (const [what, body] of refusals) {
      const r = await post(`${http}/huddles/join`, body);
      assert.notEqual(r.status, 200, `the control: ${what} really was refused`);
      assert.equal(r.body.host, undefined, `${what}: the refusal carried a host`);
      assert.ok(!JSON.stringify(r.body).includes("ann@x.example"), `${what}: the refusal named the host: ${JSON.stringify(r.body)}`);
    }
    // The control on the fixture: with the password, the same join succeeds AND names the host.
    const ok = await post(`${http}/huddles/join`, { code: made.code, identity: "eve@x.example", password: "the-password" });
    assert.equal(ok.status, 200);
    assert.equal(JoinHuddleResponseSchema.parse(ok.body).host, "ann@x.example");
  });
});
