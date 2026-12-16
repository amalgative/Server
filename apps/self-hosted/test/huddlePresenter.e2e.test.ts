/**
 * The invite list and the mode — `docs/HUDDLE.md` §A3.1, §A4 — over real WebSockets.
 *
 * ⚠⚠ The property under test is that a change of role holds from the NEXT thing a person
 * does, on connections they already have and with tickets they already hold: a ticket
 * lives ten minutes and a connection lives for hours, and both were minted with the role
 * at that moment. The server re-resolves the role from the list on every write, every
 * HTTP call and every admission; only the host's role (proved by the host key) is final.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const DAY = 86_400_000;
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-presenter-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
  });
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function post(url: string, body: unknown, ticket?: string): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(ticket ? { authorization: `Bearer ${ticket}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

function client(wsUrl: string, room: string, token: string, clientId: string) {
  const frames: ServerMsg[] = [];
  const listeners = new Set<() => void>();
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("message", (d) => {
    frames.push(JSON.parse(d.toString()) as ServerMsg);
    for (const l of listeners) l();
  });
  const opened = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room, clientId, token, presence: { name: clientId, color: "#08f" } }));
      res();
    });
  });
  const waitFor = (pred: (m: ServerMsg) => boolean, from = 0, ms = 3000) =>
    new Promise<ServerMsg>((res, rej) => {
      const check = () => {
        const hit = frames.slice(from).find(pred);
        if (hit) { listeners.delete(check); clearTimeout(timer); res(hit); }
      };
      const timer = setTimeout(() => { listeners.delete(check); rej(new Error(`no matching frame; saw ${JSON.stringify(frames.slice(from))}`)); }, ms);
      listeners.add(check);
      check();
    });
  const closed = new Promise<void>((r) => ws.once("close", () => r()));
  return { ws, frames, opened, waitFor, closed, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

const put = (id: string, author: string): MarkupOp => {
  const ts = Date.now();
  return {
    kind: "put", docId: "a-101", ts, author,
    markup: { id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null, fillOpacity: 1, lineStyle: "solid", author, createdAt: ts, subject: "Rect", x: 0, y: 0, width: 5, height: 5 } as Markup,
  };
};

/** A Huddle in INVITE mode with one document; `join` mints a ticket (or returns the refusal). */
async function huddle(http: string) {
  const h = await fetch(`${http}/huddles`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify({ title: "Level 3", identity: "ann@x.example", mode: "invite" }),
  }).then((r) => r.json() as Promise<{ huddleId: string; code: string; hostKey: string }>);
  const host = (await post(`${http}/huddles/join`, { code: h.code, identity: "ann@x.example", hostKey: h.hostKey })).body.ticket as string;
  const up = await fetch(`${http}/huddles/${h.huddleId}/documents/a-101?name=a-101.pdf`, { method: "PUT", headers: { authorization: `Bearer ${host}` }, body: PDF });
  assert.equal(up.status, 201);
  const base = `${http}/huddles/${h.huddleId}`;
  return {
    id: h.huddleId,
    host,
    base,
    join: (identity: string) => post(`${http}/huddles/join`, { code: h.code, identity }),
    ticket: async (identity: string) => {
      const j = await post(`${http}/huddles/join`, { code: h.code, identity });
      assert.equal(j.status, 200, `${identity} could not join: ${JSON.stringify(j.body)}`);
      return j.body.ticket as string;
    },
    act: (verb: string, body: unknown = {}, ticket = host) => post(`${base}/${verb}`, body, ticket),
  };
}


/* §63.14 presenter mode — the server's half: who presents is Manage's to say; WHERE they are
   is the presenter's alone to post; following is counted, and nothing moves anyone's screen. */

test("⚠⚠ presenter mode: chosen by Manage, positioned by the presenter only, followers counted", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await post(`${h.base}/invites`, { email: "bo@x.example", role: "markup" }, h.host);
    await post(`${h.base}/invites`, { email: "cy@x.example", role: "view" }, h.host);
    const bo = await h.ticket("bo@x.example");
    const cy = await h.ticket("cy@x.example");
    const A = client(ws, `project:${h.id}`, h.host, "a1");
    const B = client(ws, `project:${h.id}`, bo, "b1");
    const C = client(ws, `project:${h.id}`, cy, "c1");
    await Promise.all([A.opened, B.opened, C.opened]);
    await A.waitFor((m) => m.t === ("huddleState" as never) && ((m as unknown as { attendees: unknown[] }).attendees.length === 3));

    /* Only Manage and the host choose; a Markup attendee cannot make themselves presenter. */
    assert.equal((await post(`${h.base}/presenter`, { identity: "bo@x.example" }, bo)).status, 403, "⚠⚠ a Markup attendee made themselves the presenter");
    assert.equal((await post(`${h.base}/presenter`, { identity: "zed@x.example" }, h.host)).status, 400, "a presenter must be someone in the Huddle now");
    const from = C.frames.length;
    assert.equal((await post(`${h.base}/presenter`, { identity: "bo@x.example" }, h.host)).status, 200);
    const f1 = await C.waitFor((m) => (m as unknown as { presenter?: { name: string } }).presenter?.name === "bo@x.example", from) as unknown as { presenter: { name: string; followers: number; page?: number } };
    assert.equal(f1.presenter.followers, 0);
    assert.equal(f1.presenter.page, undefined, "no position before the presenter has said one");

    /* ⚠⚠ Only the presenter posts where they are. */
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "a-101", page: 3 }, h.host)).status, 403, "⚠⚠ the HOST moved the presenter's position — nobody but the presenter may");
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "nope", page: 0 }, bo)).status, 404);
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "a-101", page: 3, viewport: { zoom: 0 } }, bo)).status, 400);
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "a-101", page: 3, viewport: { zoom: 100 } }, bo)).status, 400);
    const f2from = C.frames.length;
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "a-101", page: 3 }, bo)).status, 200);
    const f2 = await C.waitFor((m) => (m as unknown as { presenter?: { page?: number } }).presenter?.page === 3, f2from) as unknown as { presenter: { docId: string; viewport?: unknown } };
    assert.equal(f2.presenter.docId, "a-101");
    assert.equal(f2.presenter.viewport, undefined);

    /* Viewport zoom & pan broadcast in huddleState; changing page without viewport clears prior viewport. */
    const fvpFrom = C.frames.length;
    const vpRes = await post(`${h.base}/presenter/at`, { docId: "a-101", page: 3, viewport: { zoom: 2.5, x: 120, y: 340, fit: "custom" } }, bo);
    assert.equal(vpRes.status, 200);
    assert.deepEqual(vpRes.body.viewport, { zoom: 2.5, x: 120, y: 340, fit: "custom" });
    const fvp = await C.waitFor(
      (m) => (m as unknown as { presenter?: { viewport?: { zoom?: number } } }).presenter?.viewport?.zoom === 2.5,
      fvpFrom,
    ) as unknown as { presenter: { viewport?: { zoom?: number; x?: number; y?: number; fit?: string } } };
    assert.deepEqual(fvp.presenter.viewport, { zoom: 2.5, x: 120, y: 340, fit: "custom" });

    const fclearFrom = C.frames.length;
    assert.equal((await post(`${h.base}/presenter/at`, { docId: "a-101", page: 4 }, bo)).status, 200);
    const fclear = await C.waitFor((m) => (m as unknown as { presenter?: { page?: number } }).presenter?.page === 4, fclearFrom) as unknown as { presenter: { viewport?: unknown } };
    assert.equal(fclear.presenter.viewport, undefined, "changing page without viewport clears prior page viewport");

    /* Following is counted — the presenter sees it; the presenter cannot follow themselves. */
    assert.equal((await post(`${h.base}/follow`, { following: true }, bo)).status, 400);
    const f3from = B.frames.length;
    assert.equal((await post(`${h.base}/follow`, { following: true }, cy)).status, 200, "a View attendee may follow");
    assert.equal((await post(`${h.base}/follow`, { following: true }, h.host)).status, 200);
    await B.waitFor((m) => (m as unknown as { presenter?: { followers: number } }).presenter?.followers === 2, f3from);
    /* A follower who leaves altogether stops counting. */
    const f4from = B.frames.length;
    C.ws.close();
    await B.waitFor((m) => (m as unknown as { presenter?: { followers: number } }).presenter?.followers === 1, f4from);

    /* Clearing ends it for everyone — and a new presenter starts with nobody following. */
    const f5from = A.frames.length;
    assert.equal((await post(`${h.base}/presenter`, { identity: null }, h.host)).status, 200);
    await A.waitFor((m) => m.t === ("huddleState" as never) && (m as unknown as { presenter?: unknown }).presenter === undefined, f5from);
    assert.equal((await post(`${h.base}/follow`, { following: true }, h.host)).status, 409, "following nobody");
  });
});
