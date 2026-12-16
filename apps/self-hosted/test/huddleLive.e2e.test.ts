/**
 * The control room — `docs/HUDDLE.md` §A10, §A11 step 5 — over real WebSockets.
 *
 * The step's gate, from the spec: **two clients; the host adds a document; the other
 * receives it WITHOUT reconnecting.** Plus what makes the frame safe to send at all:
 * it is built PER RECIPIENT — each person's own `role`, and a removed document listed
 * for Manage and the host but never for anyone else — and a document room is TOLD when
 * it goes read-only, instead of finding out one refused markup at a time.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { HuddleStateFrameSchema, PROTOCOL_VERSION, SCHEMA_VERSION, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-live-"));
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

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

async function huddle(http: string) {
  const h = await post(`${http}/huddles`, { title: "Level 3", identity: "ann@x", mode: "open", openRole: "markup" }, { authorization: `Bearer ${ADMIN}` });
  const host = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
  return {
    id: h.body.huddleId as string,
    hostTicket: host.body.ticket as string,
    join: async (identity: string) => (await post(`${http}/huddles/join`, { code: h.body.code, identity })).body.ticket as string,
  };
}

const upload = (http: string, id: string, docId: string, ticket: string) =>
  fetch(`${http}/huddles/${id}/documents/${docId}?name=${docId}.pdf`, { method: "PUT", headers: { authorization: `Bearer ${ticket}` }, body: PDF });

/** A client that records every frame, so a test can wait for one matching a condition. */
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
  /** Resolve with the first frame (seen so far or arriving) that satisfies `pred`, AFTER index `from`. */
  const waitFor = (pred: (m: ServerMsg) => boolean, from = 0, ms = 3000) =>
    new Promise<ServerMsg>((res, rej) => {
      const check = () => {
        const hit = frames.slice(from).find(pred);
        if (hit) { listeners.delete(check); clearTimeout(timer); res(hit); }
      };
      const timer = setTimeout(() => { listeners.delete(check); rej(new Error(`no matching frame; saw ${JSON.stringify(frames.slice(from).map((f) => f.t))}`)); }, ms);
      listeners.add(check);
      check();
    });
  return { ws, frames, opened, waitFor };
}

type State = Extract<ServerMsg, { t: "huddleState" }>;
const isState = (m: ServerMsg): m is State => m.t === "huddleState";

test("⚠⚠⚠ THE GATE: the host adds a document and another attendee sees it WITHOUT reconnecting", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const host = client(ws, `project:${h.id}`, h.hostTicket, "host");
    const bo = client(ws, `project:${h.id}`, await h.join("bo@x"), "bo");
    await Promise.all([host.opened, bo.opened]);
    const first = (await bo.waitFor(isState)) as State;
    assert.deepEqual(first.documents, [], "the control — nothing added yet");
    /* ⚠ The frame is a real envelope frame, not something only this test understands. */
    HuddleStateFrameSchema.parse(first);

    const mark = bo.frames.length;
    assert.equal((await upload(http, h.id, "a-101", h.hostTicket)).status, 201);
    const after = (await bo.waitFor((m) => isState(m) && m.documents.some((d) => d.docId === "a-101"), mark)) as State;
    assert.equal(after.documents[0]!.status, "open");
    assert.equal(bo.ws.readyState, bo.ws.OPEN, "bo had to reconnect to see it");
  });
});

test("⚠⚠⚠ each person gets THEIR OWN view — their role, and removed documents only for Manage and the host", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await upload(http, h.id, "a-101", h.hostTicket);
    await upload(http, h.id, "a-102", h.hostTicket);
    const host = client(ws, `project:${h.id}`, h.hostTicket, "host");
    const bo = client(ws, `project:${h.id}`, await h.join("bo@x"), "bo");
    await Promise.all([host.opened, bo.opened]);
    await host.waitFor(isState);
    await bo.waitFor(isState);

    const [hm, bm] = [host.frames.length, bo.frames.length];
    await post(`${http}/huddles/${h.id}/documents/a-102/update`, { status: "removed" }, { authorization: `Bearer ${h.hostTicket}` });
    const hostView = (await host.waitFor((m) => isState(m) && m.documents.some((d) => d.docId === "a-102" && d.status === "removed"), hm)) as State;
    const boView = (await bo.waitFor((m) => isState(m) && !m.documents.some((d) => d.docId === "a-102"), bm)) as State;

    assert.equal(hostView.role, "host");
    assert.equal(boView.role, "markup", "⚠⚠ a frame carried somebody else's role");
    assert.deepEqual(boView.documents.map((d) => d.docId), ["a-101"], "⚠⚠⚠ a Markup attendee was told about a REMOVED document");
    assert.deepEqual(hostView.documents.map((d) => d.docId).sort(), ["a-101", "a-102"]);
  });
});

test("attendees: someone joining or leaving updates everyone else's list, and two windows are one person", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const host = client(ws, `project:${h.id}`, h.hostTicket, "host");
    await host.opened;
    await host.waitFor((m) => isState(m) && m.attendees.length === 1);

    const ticket = await h.join("bo@x");
    const bo1 = client(ws, `project:${h.id}`, ticket, "bo-window-1");
    const bo2 = client(ws, `project:${h.id}`, ticket, "bo-window-2");
    await Promise.all([bo1.opened, bo2.opened]);
    /* ⚠ Wait until BOTH windows are registered — each has received its own state — then
       force a fresh update and inspect THAT. The first version read the first frame that
       mentioned Bo, sent when only one window had joined, so it showed one entry whether
       or not de-duplication worked; a mutation listing two windows as two people SURVIVED. */
    await bo1.waitFor(isState);
    await bo2.waitFor(isState);
    const mark = host.frames.length;
    await upload(http, h.id, "a-101", h.hostTicket);
    const both = (await host.waitFor((m) => isState(m) && m.documents.some((d) => d.docId === "a-101"), mark)) as State;
    assert.equal(both.attendees.filter((a) => a.name === "bo@x").length, 1, "one person with two windows was listed twice");
    /* ⚠ A self-hosted name is a CLAIM, and the frame must say so (§A3.3). */
    assert.equal(both.attendees.find((a) => a.name === "bo@x")!.verified, false);

    const leaveMark = host.frames.length;
    bo1.ws.close();
    bo2.ws.close();
    await host.waitFor((m) => isState(m) && !m.attendees.some((a) => a.name === "bo@x"), leaveMark);
  });
});

test("⚠⚠ a document room is TOLD when it goes read-only, and when it opens again", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await upload(http, h.id, "a-101", h.hostTicket);
    const bo = client(ws, `doc:${h.id}/a-101`, await h.join("bo@x"), "bo");
    await bo.opened;
    await bo.waitFor((m) => m.t === "welcome");

    let mark = bo.frames.length;
    await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "locked" }, { authorization: `Bearer ${h.hostTicket}` });
    const closed = await bo.waitFor((m) => m.t === "roomState", mark);
    assert.deepEqual(closed, { t: "roomState", readOnly: true, reason: "locked" });

    mark = bo.frames.length;
    await post(`${http}/huddles/${h.id}/documents/a-101/update`, { status: "open" }, { authorization: `Bearer ${h.hostTicket}` });
    assert.deepEqual(await bo.waitFor((m) => m.t === "roomState", mark), { t: "roomState", readOnly: false });

    /* A rename does not pretend the room changed state. */
    mark = bo.frames.length;
    await post(`${http}/huddles/${h.id}/documents/a-101/update`, { name: "A-101 rev B.pdf" }, { authorization: `Bearer ${h.hostTicket}` });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(bo.frames.slice(mark).filter((m) => m.t === "roomState").length, 0, "a rename sent a roomState frame");
  });
});

test("⚠ a frame is only ever sent to a Huddle's own connections — never to another Huddle's", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const a = await huddle(http);
    const b = await huddle(http);
    const inB = client(ws, `project:${b.id}`, b.hostTicket, "b-host");
    await inB.opened;
    await inB.waitFor(isState);
    const mark = inB.frames.length;
    await upload(http, a.id, "secret-sheet", a.hostTicket);
    await new Promise((r) => setTimeout(r, 400));
    const leaked = inB.frames.slice(mark).filter((m) => JSON.stringify(m).includes("secret-sheet"));
    assert.deepEqual(leaked, [], "⚠⚠⚠ a change in Huddle A was sent to Huddle B's attendees");
  });
});
