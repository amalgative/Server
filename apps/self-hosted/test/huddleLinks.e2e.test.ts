/**
 * A finished round's download links — `docs/HUDDLE.md` §A9.2, the rest of §A11 step 7.
 *
 * One stored, hashed, revocable, counted link per (recipient, artifact); served at
 * `/d/<token>` with its own capability, so it can never open a `/p/` sheet link nor the
 * reverse. A link lives exactly as long as its Huddle: it survives a reopen and dies —
 * row and all — with the purge.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { huddleLinkTarget } from "@amalgative/protocol";
import { SqliteStore, huddleLinkPrefix } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const DAY = 86_400_000;
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; dataDir: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-links-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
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


const CSV = Buffer.from("id,author\nm-1,aa@x\n");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A FINISHED Huddle with two artifacts in its manifest. */
async function finished(http: string) {
  const h = await huddle(http);
  assert.equal((await h.act("finish")).status, 200);
  assert.equal((await h.putArtifact("A-101.pdf", PDF)).status, 201);
  assert.equal((await h.putArtifact("report.csv", CSV)).status, 201);
  const done = await h.act("complete", { artifacts: [
    { name: "A-101.pdf", kind: "annotated", sha256: sha(PDF), bytes: PDF.length },
    { name: "report.csv", kind: "report", sha256: sha(CSV), bytes: CSV.length },
  ] });
  assert.equal(done.status, 200);
  return h;
}

type Minted = { id: string; recipient: string; artifact: string; path: string };
const mint = async (h: Awaited<ReturnType<typeof huddle>>, body: unknown, ticket?: string) => h.act("links", body, ticket);
const byWho = (links: Minted[], recipient: string, artifact: string) => links.find((l) => l.recipient === recipient && l.artifact === artifact)!;

test("⚠⚠ a download link serves EXACTLY its one artifact, as an attachment, and is counted", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await finished(http);
    const m = await mint(h, { recipients: ["bo@firm.example", "cy@firm.example"] });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    const links = m.body.links as Minted[];
    assert.equal(links.length, 4, "one link per (recipient, artifact)");
    assert.equal(new Set(links.map((l) => l.path)).size, 4, "two links shared a token");

    const pdf = await fetch(`${http}${byWho(links, "bo@firm.example", "A-101.pdf").path}`);
    assert.equal(pdf.status, 200);
    assert.ok(Buffer.from(await pdf.arrayBuffer()).equals(PDF), "the link served different bytes");
    assert.equal(pdf.headers.get("content-type"), "application/pdf");
    assert.match(pdf.headers.get("content-disposition") ?? "", /^attachment; filename="A-101\.pdf"/);
    assert.equal(pdf.headers.get("referrer-policy"), "no-referrer");
    const csv = await fetch(`${http}${byWho(links, "bo@firm.example", "report.csv").path}`);
    assert.ok(Buffer.from(await csv.arrayBuffer()).equals(CSV));

    const list = (await (await fetch(`${h.base}/links`, { headers: { authorization: `Bearer ${h.host}` } })).json()) as { links: { id: string; accessCount: number }[] };
    assert.equal(list.links.find((l) => l.id === byWho(links, "bo@firm.example", "A-101.pdf").id)?.accessCount, 1);
    assert.ok(!JSON.stringify(list).includes(links[0]!.path.slice(3)), "⚠⚠⚠ the host's link list carries a TOKEN");
    /* ⚠ Exactly these fields — so neither a token nor its hash can creep in unnoticed. */
    for (const row of list.links) {
      assert.deepEqual(Object.keys(row).sort(), ["accessCount", "artifact", "createdAt", "id", "recipient", "revokedAt", "round"]);
    }

    /* ⚠⚠ A token is RANDOM, not derived: minting the same (recipient, artifact) again gives
       a different one — or anyone who knew the recipient and file name could compute it. */
    const again = ((await mint(h, { recipients: ["bo@firm.example"], artifacts: ["A-101.pdf"] })).body.links as Minted[])[0]!;
    assert.notEqual(again.path, byWho(links, "bo@firm.example", "A-101.pdf").path, "⚠⚠⚠ a download token is predictable from who and what");
    assert.ok(again.path.length >= "/d/".length + 32, "a token is too short to be unguessable");
  });
});

test("⚠⚠ revoking one person's link leaves everyone else's working — and a host cannot revoke another Huddle's", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await finished(http);
    const other = await finished(http);
    const links = (await mint(h, { recipients: ["bo@x", "cy@x"], artifacts: ["A-101.pdf"] })).body.links as Minted[];
    const theirs = ((await mint(other, { recipients: ["dee@x"] })).body.links as Minted[])[0]!;
    assert.equal((await h.act("links/revoke", { id: theirs.id })).status, 404, "⚠⚠ a host revoked a link of ANOTHER Huddle");
    assert.equal((await fetch(`${http}${theirs.path}`)).status, 200);

    assert.equal((await h.act("links/revoke", { id: byWho(links, "bo@x", "A-101.pdf").id })).status, 200);
    const dead = await fetch(`${http}${byWho(links, "bo@x", "A-101.pdf").path}`);
    assert.equal(dead.status, 404);
    assert.match(await dead.text(), /no longer available/);
    assert.equal((await fetch(`${http}${byWho(links, "cy@x", "A-101.pdf").path}`)).status, 200, "revoking bo's link killed cy's");
  });
});

test("⚠ links are minted only by the host, only for a FINISHED round, only for artifacts its manifest names", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const open = await huddle(http);
    assert.equal((await mint(open, { recipients: ["bo@x"] })).status, 409, "minted links for an OPEN Huddle");
    const h = await finished(http);
    assert.equal((await mint(h, { recipients: ["bo@x"] }, await h.join("bo@x"))).status, 403);
    assert.equal((await mint(h, { recipients: ["bo@x"], artifacts: ["secret.pdf"] })).status, 400, "minted a link to a file outside the manifest");
    assert.equal((await mint(h, { recipients: [] })).status, 400);
    assert.equal((await mint(h, { recipients: ["bo@x"], round: 2 })).status, 404);
  });
});

test("⚠⚠⚠ a download token never opens a /p/ link, and a /p/ token never downloads", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const h = await finished(http);
    const dl = ((await mint(h, { recipients: ["bo@x"], artifacts: ["A-101.pdf"] })).body.links as Minted[])[0]!;
    assert.notEqual((await fetch(`${http}/p/${dl.path.slice(3)}`)).status, 200, "⚠⚠⚠ a Huddle download token opened a published SHEET link");

    const sheet = await fetch(`${http}/admin/links`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      /* ⚠ Aimed at a REAL artifact of this Huddle, so only the capability check stands
         between this token and the file — a "sheet-1" target would be refused by the
         target parse alone and prove nothing about the capability. */
      body: JSON.stringify({ targetId: huddleLinkTarget(h.id, 1, "A-101.pdf"), createdBy: "admin", contentType: "application/pdf", bytesBase64: PDF.toString("base64") }),
    });
    assert.equal(sheet.status, 201);
    const token = ((await sheet.json()) as { token: string }).token;
    assert.equal((await fetch(`${http}/p/${token}`)).status, 200, "the control — the sheet link works where it belongs");
    assert.notEqual((await fetch(`${http}/d/${token}`)).status, 200, "⚠⚠⚠ a published SHEET token downloaded through the Huddle route");
    assert.equal((await fetch(`${http}/d/not-a-real-token`)).status, 404);
  });
});

test("⚠⚠ a round's links survive a REOPEN, and the host's delete kills them and removes their rows", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const h = await finished(http);
    const link = ((await mint(h, { recipients: ["bo@x"], artifacts: ["A-101.pdf"] })).body.links as Minted[])[0]!;
    assert.equal((await h.act("reopen")).status, 200);
    assert.equal((await fetch(`${http}${link.path}`)).status, 200, "⚠⚠ reopening stranded a link Round 1 already handed out");

    assert.equal((await h.act("delete")).status, 200);
    const dead = await fetch(`${http}${link.path}`);
    assert.equal(dead.status, 404, "⚠⚠⚠ a download link outlived its Huddle");
    const probe = new SqliteStore(join(dataDir, "rooms.db"));
    try {
      const left = (await probe.listLinks("wsp_test")).filter((l) => l.targetId.startsWith(huddleLinkPrefix(h.id)));
      assert.deepEqual(left, [], "⚠⚠ the purge left link rows naming this Huddle's recipients");
    } finally {
      await probe.close();
    }
  });
});

test("the target a link names is under the prefix the purge deletes by", () => {
  const id = "h-abcdefghijklmnop";
  assert.ok(huddleLinkTarget(id, 3, "A-101.pdf").startsWith(huddleLinkPrefix(id)));
  assert.ok(!huddleLinkTarget("h-abcdefghijklmnoq", 1, "x.pdf").startsWith(huddleLinkPrefix(id)));
});
