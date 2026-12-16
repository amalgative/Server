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
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-invites-"));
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

test("⚠⚠ invite mode: only the list gets in, Manage invites below itself, and only the host grants Manage", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    assert.deepEqual((await h.join("bo@x.example")).body, { reason: "not-invited" });
    assert.equal((await h.act("invites", { email: "Bo@X.example ", role: "markup" })).status, 201);
    assert.equal((await h.join("bo@x.example")).body.role, "markup", "the invite's address was not normalised to the identity");

    assert.equal((await h.act("invites", { email: "cy@x.example", role: "manage" })).status, 201);
    const cy = await h.ticket("cy@x.example");
    assert.equal((await h.act("invites", { email: "dee@x.example", role: "view" }, cy)).status, 201, "Manage could not invite below itself");
    assert.equal((await h.act("invites", { email: "eve@x.example", role: "manage" }, cy)).status, 403, "⚠⚠ a Manage attendee GRANTED Manage");
    assert.equal((await h.act("invites", { email: "cy@x.example", role: "view" }, cy)).status, 403, "a Manage attendee changed a Manage invitee");
    assert.equal((await h.act("invites/remove", { email: "cy@x.example" }, cy)).status, 403, "a Manage attendee removed a Manage invitee");
    assert.equal((await h.act("invites", { email: "fay@x.example", role: "view" }, await h.ticket("bo@x.example"))).status, 403, "a Markup attendee invited someone");
    assert.equal((await h.act("invites", { email: "a@x.example, b@y.example", role: "view" })).status, 400, "⚠ two addresses in one invite");

    const list = (await (await fetch(`${h.base}/invites`, { headers: { authorization: `Bearer ${h.host}` } })).json()) as { mode: string; requireVerification: boolean; invites: { email: string; role: string }[] };
    assert.equal(list.mode, "invite");
    assert.equal(list.requireVerification, false, "the list must say whether verification is required, so the host's switch is not a guess");
    assert.deepEqual(list.invites.map((i) => `${i.email}:${i.role}`), ["bo@x.example:markup", "cy@x.example:manage", "dee@x.example:view"]);
  });
});

test("⚠⚠⚠ a DEMOTION holds from the next op on a connection that is already open — and its huddleState says so", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await h.act("invites", { email: "bo@x.example", role: "markup" });
    const t = await h.ticket("bo@x.example");
    const doc = client(ws, `doc:${h.id}/a-101`, t, "bo-doc");
    const ctl = client(ws, `project:${h.id}`, t, "bo-ctl");
    const watcher = client(ws, `doc:${h.id}/a-101`, h.host, "host-doc");
    await Promise.all([doc.opened, ctl.opened, watcher.opened]);
    await doc.waitFor((m) => m.t === "welcome");
    await ctl.waitFor((m) => m.t === "huddleState");
    doc.send({ t: "op", ops: [put("m-before", "bo@x.example")] });
    await watcher.waitFor((m) => m.t === "op" && JSON.stringify(m).includes("m-before"));

    const mark = ctl.frames.length;
    assert.equal((await h.act("invites", { email: "bo@x.example", role: "view" })).status, 200);
    const state = await ctl.waitFor((m) => m.t === "huddleState" && (m as { role: string }).role === "view", mark);
    assert.equal((state as { role: string }).role, "view");

    const dm = doc.frames.length;
    doc.send({ t: "op", ops: [put("m-after", "bo@x.example")] });
    const refused = await doc.waitFor((m) => m.t === "error", dm);
    assert.match(JSON.stringify(refused), /View/, `⚠⚠⚠ a demoted attendee kept writing on their open connection: ${JSON.stringify(refused)}`);
    assert.equal((refused as { fatal?: boolean }).fatal, false);
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!JSON.stringify(watcher.frames).includes("m-after"));
  });
});

test("⚠⚠ an old ticket carries none of what was taken away — over HTTP too", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    await h.act("invites", { email: "cy@x.example", role: "manage" });
    const cy = await h.ticket("cy@x.example");
    await h.act("invites", { email: "cy@x.example", role: "markup" });
    const up = await fetch(`${h.base}/documents/a-102?name=a.pdf`, { method: "PUT", headers: { authorization: `Bearer ${cy}` }, body: PDF });
    assert.equal(up.status, 403, "⚠⚠⚠ a ticket minted as Manage still added a document after the demotion");
    await h.act("invites/remove", { email: "cy@x.example" });
    const gone = await fetch(`${h.base}/documents/a-101/pdf`, { headers: { authorization: `Bearer ${cy}` } });
    assert.equal(gone.status, 403, "⚠⚠ a removed attendee's ticket still fetched a document");
  });
});

test("⚠⚠⚠ removing someone DISCONNECTS them from every room of the Huddle, and they cannot come back in", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await h.act("invites", { email: "bo@x.example", role: "markup" });
    const t = await h.ticket("bo@x.example");
    const doc = client(ws, `doc:${h.id}/a-101`, t, "bo-doc");
    const ctl = client(ws, `project:${h.id}`, t, "bo-ctl");
    await Promise.all([doc.opened, ctl.opened]);
    await doc.waitFor((m) => m.t === "welcome");
    await ctl.waitFor((m) => m.t === "huddleState");

    const r = await h.act("invites/remove", { email: "bo@x.example" });
    assert.deepEqual(r.body.disconnected, ["bo@x.example"]);
    await Promise.all([doc.closed, ctl.closed]);
    for (const c of [doc, ctl]) assert.ok(c.frames.some((m) => m.t === "error" && (m as { fatal?: boolean }).fatal), "a removed attendee was not told");

    const again = client(ws, `doc:${h.id}/a-101`, t, "bo-again");
    await again.opened;
    assert.match(JSON.stringify(await again.waitFor((m) => m.t === "error")), /no longer in this Huddle/);
    assert.deepEqual((await h.join("bo@x.example")).body, { reason: "not-invited" });
  });
});

test("⚠⚠ Open → Invite names who it would disconnect, and only disconnects them once the host confirms", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await h.act("invites", { email: "bo@x.example", role: "markup" });
    assert.equal((await h.act("mode", { mode: "open", openRole: "view" })).status, 200);
    const walkIn = await h.join("wes@x.example");
    assert.equal(walkIn.body.role, "view", "Invite → Open did not admit an uninvited person at the open role");

    const wes = client(ws, `project:${h.id}`, walkIn.body.ticket, "wes");
    const bo = client(ws, `project:${h.id}`, await h.ticket("bo@x.example"), "bo");
    const host = client(ws, `project:${h.id}`, h.host, "host");
    await Promise.all([wes.opened, bo.opened, host.opened]);
    for (const c of [wes, bo, host]) await c.waitFor((m) => m.t === "huddleState");

    const ask = await h.act("mode", { mode: "invite" });
    assert.equal(ask.status, 409);
    assert.deepEqual(ask.body.wouldDisconnect, ["wes@x.example"], "the warning must name exactly who would be dropped — never the host or an invitee");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(wes.ws.readyState, wes.ws.OPEN, "⚠⚠ the unconfirmed switch disconnected someone anyway");
    assert.equal((await (await fetch(`${h.base}/invites`, { headers: { authorization: `Bearer ${h.host}` } })).json() as { mode: string }).mode, "open", "the unconfirmed switch changed the mode");

    const done = await h.act("mode", { mode: "invite", confirm: true });
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.disconnected, ["wes@x.example"]);
    await wes.closed;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bo.ws.readyState, bo.ws.OPEN, "an INVITED attendee was disconnected by the switch");
    assert.equal(host.ws.readyState, host.ws.OPEN, "⚠⚠ the HOST was disconnected by the switch");
  });
});
