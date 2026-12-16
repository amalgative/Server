/**
 * Finish, cancel, complete, reopen, delete — `docs/HUDDLE.md` §A5, §A7, §A11 step 6 — over
 * real WebSockets.
 *
 * The step's gate, from the spec: **an op in flight across finish is refused** (made
 * deterministic in `huddleFinishRace.test.ts`; here, on a live connection), and **Round
 * 1's final snapshot is byte-identical after Round 2 edits**. Plus step 7's manifest gate:
 * a manifest naming a file the server never received keeps the Huddle FINISHING.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-finish-"));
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

/** An open-mode Huddle with one document, and a way to mint tickets. */
async function huddle(http: string) {
  const h = await fetch(`${http}/huddles`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
    body: JSON.stringify({ title: "Level 3", identity: "ann@x", mode: "open", openRole: "markup" }),
  }).then((r) => r.json() as Promise<{ huddleId: string; code: string; hostKey: string }>);
  const host = (await post(`${http}/huddles/join`, { code: h.code, identity: "ann@x", hostKey: h.hostKey })).body.ticket as string;
  const up = await fetch(`${http}/huddles/${h.huddleId}/documents/a-101?name=a-101.pdf`, { method: "PUT", headers: { authorization: `Bearer ${host}` }, body: PDF });
  assert.equal(up.status, 201);
  const base = `${http}/huddles/${h.huddleId}`;
  return {
    id: h.huddleId,
    code: h.code,
    host,
    base,
    join: async (identity: string) => (await post(`${http}/huddles/join`, { code: h.code, identity })).body.ticket as string,
    act: (verb: string, body: unknown = {}, ticket = host) => post(`${base}/${verb}`, body, ticket),
    final: (round: number, ticket = host) => fetch(`${base}/documents/a-101/final?round=${round}`, { headers: { authorization: `Bearer ${ticket}` } }),
    putArtifact: (name: string, bytes: Buffer, round = 1, ticket = host) =>
      fetch(`${base}/rounds/${round}/artifacts/${encodeURIComponent(name)}`, { method: "PUT", headers: { authorization: `Bearer ${ticket}` }, body: bytes }),
  };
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
const isRoomState = (m: ServerMsg) => m.t === "roomState";

test("⚠⚠⚠ THE GATE, part 1: finishing makes a LIVE room read-only at once — told, and refused — and cancel undoes it", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const room = `doc:${h.id}/a-101`;
    const A = client(ws, room, await h.join("aa@x"), "A");
    const B = client(ws, room, await h.join("bb@x"), "B");
    await Promise.all([A.opened, B.opened]);
    await A.waitFor((m) => m.t === "welcome");
    await B.waitFor((m) => m.t === "welcome");

    let mark = A.frames.length;
    assert.equal((await h.act("finish")).status, 200);
    assert.deepEqual(await A.waitFor(isRoomState, mark), { t: "roomState", readOnly: true, reason: "finishing" });

    mark = A.frames.length;
    A.send({ t: "op", ops: [put("m-after", "aa@x")] });
    const refused = await A.waitFor((m) => m.t === "error", mark);
    assert.match(JSON.stringify(refused), /huddle_finished/);
    assert.equal((refused as { fatal?: boolean }).fatal, false, "a finish disconnected the attendee instead of refusing the op");
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(!JSON.stringify(B.frames).includes("m-after"), "⚠⚠⚠ a markup went through AFTER the Huddle was finished");

    mark = A.frames.length;
    assert.equal((await h.act("cancel")).status, 200);
    assert.deepEqual(await A.waitFor(isRoomState, mark), { t: "roomState", readOnly: false });
    A.send({ t: "op", ops: [put("m-again", "aa@x")] });
    await B.waitFor((m) => m.t === "op" && JSON.stringify(m).includes("m-again"));
  });
});

test("⚠⚠⚠ THE GATE, part 2: Round 1's final snapshot is BYTE-IDENTICAL after Round 2 edits", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const room = `doc:${h.id}/a-101`;
    const A = client(ws, room, await h.join("aa@x"), "A");
    const B = client(ws, room, await h.join("bb@x"), "B");
    await Promise.all([A.opened, B.opened]);
    await A.waitFor((m) => m.t === "welcome");
    A.send({ t: "op", ops: [put("m-round-1", "aa@x")] });
    await B.waitFor((m) => m.t === "op" && JSON.stringify(m).includes("m-round-1"));

    assert.equal((await h.final(1)).status, 409, "an OPEN round has no final snapshot");
    assert.equal((await h.act("finish")).status, 200);
    const round1 = Buffer.from(await (await h.final(1)).arrayBuffer());
    assert.match(round1.toString(), /m-round-1/, "the archive is missing a markup made before the finish");

    assert.equal((await h.act("complete", { artifacts: [] })).status, 200);
    const mark = A.frames.length;
    const re = await h.act("reopen");
    assert.deepEqual(re.body, { state: "open", round: 2 });

    await A.waitFor((m) => isRoomState(m) && (m as { readOnly: boolean }).readOnly === false, mark);
    A.send({ t: "op", ops: [put("m-round-2", "aa@x")] });
    await B.waitFor((m) => m.t === "op" && JSON.stringify(m).includes("m-round-2"));

    const again = Buffer.from(await (await h.final(1)).arrayBuffer());
    assert.ok(again.equals(round1), "⚠⚠⚠ Round 2's edits rewrote Round 1's archive");
    assert.doesNotMatch(again.toString(), /m-round-2/);
    assert.equal((await h.final(2)).status, 409, "round 2 is open — it has no final snapshot yet");
    assert.equal((await h.final(3)).status, 404);
  });
});

test("⚠⚠ a manifest is checked against the FILES: one never received, or received different, keeps the Huddle FINISHING", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    const csv = Buffer.from("id,author\nm-1,aa@x\n");
    const sha = createHash("sha256").update(csv).digest("hex");
    assert.equal((await h.putArtifact("report.csv", csv)).status, 409, "an artifact was accepted while the Huddle was OPEN");
    assert.equal((await h.act("finish")).status, 200);

    const never = await h.act("complete", { artifacts: [{ name: "report.csv", kind: "report", sha256: sha, bytes: csv.length }] });
    assert.equal(never.status, 409);
    assert.equal(never.body.missing, "report.csv");

    assert.equal((await h.putArtifact("report.csv", csv)).status, 201);
    const wrong = await h.act("complete", { artifacts: [{ name: "report.csv", kind: "report", sha256: "0".repeat(64), bytes: csv.length }] });
    assert.equal(wrong.status, 409, "⚠⚠ a manifest whose hash matches nothing the server holds completed the finish");
    assert.equal(wrong.body.mismatch, "report.csv");
    assert.equal((await h.act("reopen")).status, 409, "still FINISHING — reopen needs FINISHED");

    const before = Date.now();
    const done = await h.act("complete", { artifacts: [{ name: "report.csv", kind: "report", sha256: sha, bytes: csv.length }] });
    assert.equal(done.status, 200);
    assert.equal(done.body.state, "finished");
    assert.ok(done.body.purgeAt >= before + 30 * DAY && done.body.purgeAt <= Date.now() + 30 * DAY, "the retention clock (30 days by default) did not start at completion");
    assert.equal((await h.putArtifact("late.csv", csv)).status, 409, "an artifact was accepted after the finish completed");
  });
});

test("⚠ an artifact name cannot climb out of its round's folder", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    await h.act("finish");
    for (const bad of ["../escape.pdf", ".hidden", "a/b.pdf", "..", "x..y"]) {
      /* Encoded, as a client would send it — so a "/" arrives as %2F and must be refused by
         the NAME rule (400). A bare ".." is normalised away by the client's URL parser and
         never reaches a route at all (404); either way, nothing is stored. */
      const status = (await h.putArtifact(bad, Buffer.from("x"))).status;
      assert.ok(status === 400 || (bad === ".." && status === 404), `artifact name ${JSON.stringify(bad)} answered ${status}`);
    }
    assert.equal((await h.putArtifact("A-101 (flattened).pdf", PDF)).status, 201);
  });
});

test("⚠⚠ only the HOST moves the state machine, and only from the right state", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    const other = await huddle(http);
    const bo = await h.join("bo@x");
    for (const verb of ["finish", "reopen", "delete", "retention"]) {
      assert.equal((await h.act(verb, { days: 5 }, bo)).status, 403, `a Markup attendee could ${verb}`);
    }
    assert.equal((await h.act("finish", {}, other.host)).status, 403, "⚠⚠ another Huddle's host ticket finished this one");
    assert.equal((await h.act("reopen")).status, 409, "reopened an OPEN Huddle");
    assert.equal((await h.act("complete", { artifacts: [] })).status, 409, "completed a Huddle that was never finished");
    assert.equal((await h.act("cancel")).status, 409);
    assert.equal((await h.act("finish")).status, 200);
    assert.equal((await h.act("finish")).status, 409, "finished twice");
  });
});

test("⚠⚠ someone joining a FINISHED document is told it is read-only straight away", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    await h.act("finish");
    await h.act("complete", { artifacts: [] });
    const A = client(ws, `doc:${h.id}/a-101`, await h.join("aa@x"), "A");
    await A.opened;
    assert.deepEqual(await A.waitFor(isRoomState), { t: "roomState", readOnly: true, reason: "finished" });
  });
});

test("⚠⚠ the host's DELETE is a purge: live connections are dropped with huddle_purged, and everything answers 410", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = await huddle(http);
    const ticket = await h.join("aa@x");
    const A = client(ws, `doc:${h.id}/a-101`, ticket, "A");
    await A.opened;
    await A.waitFor((m) => m.t === "welcome");
    const del = await h.act("delete");
    assert.equal(del.status, 200);
    const kicked = await A.waitFor((m) => m.t === "error");
    assert.match(JSON.stringify(kicked), /huddle_purged/);
    await A.closed;
    /* ⚠ The TOMBSTONE answers the right code with 410 — a plain delete would say "bad code". */
    const late = await post(`${http}/huddles/join`, { code: h.code, identity: "aa@x" });
    assert.equal(late.status, 410, `the host's delete left no tombstone: ${JSON.stringify(late)}`);
    assert.equal((await h.final(1)).status, 410);
    assert.equal((await h.act("reopen")).status, 410);
    /* ⚠ The room is not re-created empty: a stale client cannot get back in. */
    const B = client(ws, `doc:${h.id}/a-101`, ticket, "B");
    await B.opened;
    const refused = await B.waitFor((m) => m.t === "error");
    assert.match(JSON.stringify(refused), /no longer exists/);
  });
});

test("retention: a FINISHED Huddle's date moves when the host changes it, and null keeps it until deleted", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await huddle(http);
    await h.act("finish");
    const done = await h.act("complete", { artifacts: [] });
    const finishedAround = done.body.purgeAt - 30 * DAY;
    const one = await h.act("retention", { days: 1 });
    assert.equal(one.status, 200);
    assert.ok(Math.abs(one.body.purgeAt - (finishedAround + DAY)) < 5_000, "the new date is not counted from the finish");
    const keep = await h.act("retention", { days: null });
    assert.deepEqual(keep.body, { retentionDays: null });
    assert.equal((await h.act("retention", { days: 0 })).status, 400);
    const re = await h.act("reopen");
    assert.equal(re.status, 200);
  });
});
