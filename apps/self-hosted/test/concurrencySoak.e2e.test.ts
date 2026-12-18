/**
 * Mixed HTTP + WebSocket soak & storage concurrency test:
 * Runs 6 simultaneous WebSocket clients (Redline, Draft, Sequence) alongside parallel
 * Huddle uploads, Plan Room check-out/check-in, Draft Space XREF asset uploads,
 * live inline-to-disk blob offload (POST /admin/blobs/offload), and SQLite hot backup
 * creation + PRAGMA integrity_check verification (POST /admin/backups/verify).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  DRAFT_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  WorkspacePermissionsSchema,
  type Markup,
  type ServerMsg,
} from "@amalgative/protocol";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";

const WORKSPACE = "wsp_soak";
const ADMIN = "soak-admin-token-0123456789";
const AUTH = { authorization: `Bearer ${ADMIN}` };
const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const pdf = (tag: string) => Buffer.from(`%PDF-1.4\n% ${tag} ${"x".repeat(4096)}\n%%EOF\n`, "utf8");

function connectWs(url: string, hello: Record<string, unknown>, openSockets: Set<WebSocket>) {
  const frames: ServerMsg[] = [];
  const errors: string[] = [];
  const ws = new WebSocket(url);
  openSockets.add(ws);
  ws.on("message", (d) => {
    const f = JSON.parse(d.toString()) as ServerMsg;
    frames.push(f);
    if (f.t === "error") errors.push(`${f.code}: ${f.message}`);
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify(hello));
      resolve();
    });
  });
  const waitFor = async (pred: (m: ServerMsg) => boolean, ms = 8000): Promise<ServerMsg> => {
    const until = Date.now() + ms;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) return hit;
      if (Date.now() > until) throw new Error(`WS timeout; frames=${frames.length} errors=${JSON.stringify(errors)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return { ws, frames, errors, opened, waitFor, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

test("mixed WS + HTTP soak with Plan Room checkout, Draft XREF, AMED_BLOB_DIR offload, and verified backup", { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "amed-soak-"));
  const dataDir = join(root, "data");
  const blobDir = join(root, "blobs");
  mkdirSync(dataDir, { recursive: true });

  const seed = new SqliteStore(join(dataDir, "rooms.db"));
  await seed.savePermissions(
    WorkspacePermissionsSchema.parse({
      workspaceId: WORKSPACE,
      assignments: [
        { id: "s1", principal: { kind: "user", id: "seq1@firm.example" }, role: "editor", scope: "workspace" },
        { id: "s2", principal: { kind: "user", id: "seq2@firm.example" }, role: "editor", scope: "workspace" },
      ],
      groups: [],
      dynamicViews: [],
    }),
  );
  seed.close();

  const openSockets = new Set<WebSocket>();
  const cfg = {
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir,
    blobDir,
    adminToken: ADMIN,
    joinCode: "soak-join",
    hostCode: "soak-host",
    workspaceId: WORKSPACE,
    dev: true,
  };
  const srv = await startSelfHostedServer(cfg);
  const http = srv.url.replace(/^ws/, "http");

  try {
    // Seed 2 Redline, 2 Draft, 2 Sequence WS clients
    const wsClients = [
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "redline",
        room: "doc:soak/rl", clientId: "rl-1", token: "soak-join", identity: "rl1@firm.example", presence: { name: "RL1", color: "#0af" },
      }, openSockets),
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "redline",
        room: "doc:soak/rl", clientId: "rl-2", token: "soak-join", identity: "rl2@firm.example", presence: { name: "RL2", color: "#0af" },
      }, openSockets),
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "draft", productSchemaVersion: DRAFT_SCHEMA_VERSION,
        room: "doc:soak/dr", clientId: "dr-1", token: "soak-join", identity: "dr1@firm.example", presence: { name: "DR1", color: "#0c8" },
      }, openSockets),
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "draft", productSchemaVersion: DRAFT_SCHEMA_VERSION,
        room: "doc:soak/dr", clientId: "dr-2", token: "soak-join", identity: "dr2@firm.example", presence: { name: "DR2", color: "#0c8" },
      }, openSockets),
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "sequence", productSchemaVersion: SHEET_SCHEMA_VERSION,
        room: "project:soak-seq", clientId: "seq-1", token: "soak-join", identity: "seq1@firm.example", presence: { name: "SQ1", color: "#fa0" },
      }, openSockets),
      connectWs(srv.url, {
        t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "sequence", productSchemaVersion: SHEET_SCHEMA_VERSION,
        room: "project:soak-seq", clientId: "seq-2", token: "soak-join", identity: "seq2@firm.example", presence: { name: "SQ2", color: "#fa0" },
      }, openSockets),
    ];
    await Promise.all(wsClients.map((c) => c.opened));
    await Promise.all(wsClients.map((c) => c.waitFor((m) => m.t === "welcome")));
    wsClients[4]!.send({ t: "sheetColumns", sheetId: WORKSPACE, derivedColumnIds: [] });

    // Parallel WS traffic + Huddle + Plan Room checkout/checkin + Draft Space XREF asset uploads
    const httpWork = (async () => {
      // Huddle + PDF upload
      const hRes = await fetch(`${http}/huddles`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ title: "Soak Huddle", identity: "host@firm.example" }),
      });
      assert.equal(hRes.status, 201);
      const h = (await hRes.json()) as { huddleId: string; code: string; hostKey: string };
      const hj = (await (await fetch(`${http}/huddles/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: h.code, identity: "host@firm.example", hostKey: h.hostKey }),
      })).json()) as { ticket: string };
      const hPdf = pdf("huddle-doc");
      const hPut = await fetch(`${http}/huddles/${h.huddleId}/documents/doc1?name=Soak.pdf&pages=1&sha256=${sha(hPdf)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${hj.ticket}` },
        body: hPdf,
      });
      assert.equal(hPut.status, 201);

      // Plan Room + upload + checkout + checkin
      const prRes = await fetch(`${http}/planrooms`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ title: "Soak Plan Room", identity: "host@firm.example" }),
      });
      assert.equal(prRes.status, 201);
      const pr = (await prRes.json()) as { planroomId: string; code: string; hostKey: string };
      const prj = (await (await fetch(`${http}/planrooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pr.code, identity: "host@firm.example", hostKey: pr.hostKey }),
      })).json()) as { ticket: string };
      const prv1 = pdf("pr-v1");
      const addF = await fetch(`${http}/planrooms/${pr.planroomId}/files?name=A-101.pdf&sha256=${sha(prv1)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${prj.ticket}` },
        body: prv1,
      });
      assert.equal(addF.status, 201);
      const fDoc = (await addF.json()) as { fileId: string };
      assert.equal((await fetch(`${http}/planrooms/${pr.planroomId}/files/${fDoc.fileId}/checkout`, {
        method: "POST",
        headers: { authorization: `Bearer ${prj.ticket}`, "content-type": "application/json" },
        body: "{}",
      })).status, 200);
      const prv2 = pdf("pr-v2");
      assert.equal((await fetch(`${http}/planrooms/${pr.planroomId}/files/${fDoc.fileId}/checkin?sha256=${sha(prv2)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${prj.ticket}` },
        body: prv2,
      })).status, 200);

      // Draft Space + asset upload
      const dsRes = await fetch(`${http}/draft-spaces`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ title: "Soak Draft Space", identity: "host@firm.example" }),
      });
      assert.equal(dsRes.status, 201);
      const ds = (await dsRes.json()) as { spaceId: string; code: string; hostKey: string };
      const dsj = (await (await fetch(`${http}/draft-spaces/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: ds.code, identity: "host@firm.example", hostKey: ds.hostKey }),
      })).json()) as { ticket: string };
      const dwgRes = await fetch(`${http}/draft-spaces/${ds.spaceId}/drawings`, {
        method: "POST",
        headers: { authorization: `Bearer ${dsj.ticket}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Detail.amdr" }),
      });
      assert.equal(dwgRes.status, 201);
      const asset = Buffer.from("xref-soak-asset-" + "y".repeat(2048));
      const putAsset = await fetch(`${http}/draft-spaces/${ds.spaceId}/assets?name=detail.png&sha256=${sha(asset)}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${dsj.ticket}` },
        body: asset,
      });
      assert.equal(putAsset.status, 201);
    })();

    const wsWork = (async () => {
      for (let i = 0; i < 12; i++) {
        wsClients[i % 2]!.send({
          t: "op",
          ops: [{
            kind: "put",
            docId: "rl",
            ts: 1000 + i,
            author: `rl-${(i % 2) + 1}`,
            markup: {
              id: `soak-m-${i}`, type: "rectangle", page: 0, layerId: null,
              strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null, fillOpacity: 1,
              lineStyle: "solid", author: "RL", createdAt: 1000 + i, subject: "Soak",
              x: i, y: i, width: 10, height: 10,
            } as Markup,
          }],
        });
        wsClients[4 + (i % 2)]!.send({
          t: "sheetOp",
          ops: [{
            kind: "row",
            sheetId: WORKSPACE,
            rowId: `soak-r-${i}`,
            parentId: null,
            order: `a${String(i).padStart(3, "0")}`,
            ts: 2000 + i,
            author: `seq${1 + (i % 2)}@firm.example`,
          }],
        });
        wsClients[i % 2]!.send({ t: "chatSend", id: `chat-${i}`, body: `soak msg ${i}` });
        await new Promise((r) => setTimeout(r, 15));
      }
    })();

    await Promise.all([httpWork, wsWork]);
    for (const c of wsClients) {
      assert.deepEqual(c.errors, [], `unexpected WS errors on client: ${c.errors.join("; ")}`);
    }

    // Live blob offload + backup create & verify
    const offloadRes = await fetch(`${http}/admin/blobs/offload`, { method: "POST", headers: AUTH });
    assert.equal(offloadRes.status, 200);
    const bkpRes = await fetch(`${http}/admin/backups/create`, { method: "POST", headers: AUTH });
    assert.equal(bkpRes.status, 201);
    const bkpDoc = (await bkpRes.json()) as { file: string };
    const verifyRes = await fetch(`${http}/admin/backups/verify`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ file: bkpDoc.file }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyDoc = (await verifyRes.json()) as { ok: boolean; integrity: string };
    assert.equal(verifyDoc.ok, true);
    assert.equal(verifyDoc.integrity, "ok");
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});
