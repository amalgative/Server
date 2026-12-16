/**
 * Concurrency & SQLite WAL stress test (24 simultaneous WebSocket clients):
 * - 8 Redline clients pushing distinct LWW markups in doc:stress/d1
 * - 8 Sequence clients pushing distinct rows & cells + querying history in project:stress-seq
 * - 4 Draft clients pushing deltas + forking branches in doc:stress-draft/main
 * - 4 Chat clients sending chat messages in project:stress-chat
 * Verifies zero WS error frames, zero SQLITE_BUSY errors, and full persistence across restart.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import {
  ALL,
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
import type { SelfHostedConfig } from "../src/config.ts";

const WORKSPACE = "wsp_stress";
const ADMIN = "stress-admin";

function cfg(dataDir: string): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "stress-code",
    adminToken: ADMIN,
    maxRooms: 0,
    maxMembersPerRoom: 100,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: WORKSPACE,
    hostCode: "",
  };
}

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
    ws.once("error", (e) => reject(e));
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
      if (Date.now() > until) throw new Error(`timeout waiting for WS frame; frames=${frames.length}, errors=${JSON.stringify(errors)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return { ws, frames, errors, opened, waitFor, send: (msg: unknown) => ws.send(JSON.stringify(msg)) };
}

const makeMarkup = (id: string, author: string, ts: number): Markup =>
  ({
    id,
    type: "rectangle",
    page: 0,
    layerId: null,
    strokeColor: "#000",
    strokeWidth: 1,
    strokeOpacity: 1,
    fillColor: null,
    fillOpacity: 1,
    lineStyle: "solid",
    author,
    createdAt: ts,
    subject: "Stress",
    x: ts,
    y: ts,
    width: 10,
    height: 10,
  }) as Markup;

test("24 concurrent WebSocket clients across Redline, Sequence, Draft, and Chat persist cleanly across WAL restart", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-concurrency-"));
  const seedStore = new SqliteStore(join(dataDir, "rooms.db"));
  await seedStore.savePermissions(
    WorkspacePermissionsSchema.parse({
      workspaceId: WORKSPACE,
      assignments: Array.from({ length: 8 }, (_, i) => ({
        id: `seq-${i}`,
        principal: { kind: "user" as const, id: `seq-${i}@firm.example` },
        role: "editor" as const,
        scope: "workspace" as const,
      })),
      groups: [],
      dynamicViews: [],
    }),
  );
  await seedStore.close();

  const openSockets = new Set<WebSocket>();
  const s1 = await startSelfHostedServer(cfg(dataDir));
  const allClients: ReturnType<typeof connectWs>[] = [];

  try {
    // Declare derived columns once on the Sequence room before concurrent writes
    const seeder = connectWs(
      s1.url,
      {
        t: "hello",
        protocol: PROTOCOL_VERSION,
        schemaVersion: SCHEMA_VERSION,
        product: "sequence",
        productSchemaVersion: SHEET_SCHEMA_VERSION,
        room: "project:stress-seq",
        clientId: "seq-seeder",
        token: "stress-code",
        identity: "seq-0@firm.example",
        presence: { name: "Seeder", color: "#08f" },
      },
      openSockets,
    );
    await seeder.opened;
    await seeder.waitFor((m) => m.t === "welcome");
    seeder.send({ t: "sheetColumns", sheetId: WORKSPACE, derivedColumnIds: [] });
    await new Promise((r) => setTimeout(r, 40));

    // Fan out 24 concurrent clients: 8 Redline + 8 Sequence + 4 Draft + 4 Chat
    const redlineClients = Array.from({ length: 8 }, (_, i) =>
      connectWs(
        s1.url,
        {
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          product: "redline",
          room: "doc:stress/d1",
          clientId: `rl-${i}`,
          token: "stress-code",
          identity: `rl-${i}@firm.example`,
          presence: { name: `RL ${i}`, color: "#0af" },
        },
        openSockets,
      ),
    );
    const seqClients = Array.from({ length: 8 }, (_, i) =>
      connectWs(
        s1.url,
        {
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          product: "sequence",
          productSchemaVersion: SHEET_SCHEMA_VERSION,
          room: "project:stress-seq",
          clientId: `seq-${i}`,
          token: "stress-code",
          identity: `seq-${i}@firm.example`,
          presence: { name: `Seq ${i}`, color: "#0a0" },
        },
        openSockets,
      ),
    );
    const draftClients = Array.from({ length: 4 }, (_, i) =>
      connectWs(
        s1.url,
        {
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          product: "draft",
          productSchemaVersion: DRAFT_SCHEMA_VERSION,
          room: "doc:stress-draft/main",
          clientId: `dr-${i}`,
          token: "stress-code",
          identity: `dr-${i}@firm.example`,
          presence: { name: `Draft ${i}`, color: "#f80" },
        },
        openSockets,
      ),
    );
    const chatClients = Array.from({ length: 4 }, (_, i) =>
      connectWs(
        s1.url,
        {
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          room: "project:stress-chat",
          clientId: `ch-${i}`,
          token: "stress-code",
          identity: `ch-${i}@firm.example`,
          presence: { name: `Chat ${i}`, color: "#a0f" },
        },
        openSockets,
      ),
    );

    allClients.push(...redlineClients, ...seqClients, ...draftClients, ...chatClients);
    await Promise.all(allClients.map(async (c) => {
      await c.opened;
      await c.waitFor((m) => m.t === "welcome");
    }));

    // Push concurrently from all 24 sockets
    await Promise.all([
      ...redlineClients.map(async (c, i) => {
        for (let j = 0; j < 4; j++) {
          const id = `m-${i}-${j}`;
          c.send({
            t: "op",
            ops: [{ kind: "put", docId: "d1", ts: 100 + i * 10 + j, author: `rl-${i}`, markup: makeMarkup(id, `rl-${i}`, 100 + j) }],
          });
        }
      }),
      ...seqClients.map(async (c, i) => {
        const rowId = `r-${i}`;
        c.send({
          t: "sheetOp",
          ops: [
            { kind: "row", sheetId: WORKSPACE, rowId, parentId: null, order: `a${i}`, ts: 200 + i, author: `seq-${i}@firm.example` },
            { kind: "cell", sheetId: WORKSPACE, rowId, columnId: "name", value: `Task ${i}`, ts: 201 + i, author: `seq-${i}@firm.example` },
          ],
        });
      }),
      ...draftClients.map(async (c, i) => {
        c.send({ t: "draftIdReq" });
        const ids = (await c.waitFor((m) => m.t === "draftIds")) as { tag: string };
        c.send({ t: "draftBranch", name: `br-${i}`, from: "main", forkSeq: 0 });
        await c.waitFor((m) => m.t === "draftBranches" && (m as { branches: { name: string }[] }).branches.some((b) => b.name === `br-${i}`));
        c.send({
          t: "draftPush",
          branch: `br-${i}`,
          deltas: [{ label: `Delta ${i}`, time: 500 + i, author: ids.tag, before: [], after: [{ id: `${ids.tag}-1`, kind: "line" }] }],
        });
      }),
      ...chatClients.map(async (c, i) => {
        c.send({ t: "chatSend", id: `chat-${i}-1`, body: `Message ${i}` });
      }),
    ]);

    // Wait for propagation & DB flushes
    await redlineClients[0]!.waitFor((m) => m.t === "op");
    seeder.send({ t: "sheetHistoryReq", sheetId: WORKSPACE, limit: 50 });
    const hist = (await seeder.waitFor((m) => m.t === "sheetHistory")) as { total: number };
    assert.ok(hist.total >= 16, `expected >= 16 persisted sheet history entries, got ${hist.total}`);

    await chatClients[0]!.waitFor((m) => m.t === "chatMessage");
    await new Promise((r) => setTimeout(r, 150));

    for (const c of allClients) {
      assert.deepEqual(c.errors, [], `unexpected socket errors: ${JSON.stringify(c.errors)}`);
    }
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s1.close();
  }

  // Restart server on the same dataDir — verify everything survived WAL checkpoint & reload!
  const s2 = await startSelfHostedServer(cfg(dataDir));
  const open2 = new Set<WebSocket>();
  try {
    const vRl = connectWs(
      s2.url,
      { t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room: "doc:stress/d1", clientId: "v-rl", token: "stress-code", presence: { name: "V", color: "#000" } },
      open2,
    );
    await vRl.opened;
    const wRl = (await vRl.waitFor((m) => m.t === "welcome")) as unknown as {
      snapshot: { markups: Record<string, unknown[]> };
    };
    assert.equal(wRl.snapshot.markups["d1"]?.length, 32, "all 32 Redline markups persisted across restart");

    const vSeq = connectWs(
      s2.url,
      { t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "sequence", room: "project:stress-seq", clientId: "v-seq", token: "stress-code", identity: "seq-0@firm.example", presence: { name: "V", color: "#000" } },
      open2,
    );
    await vSeq.opened;
    const wSeq = (await vSeq.waitFor((m) => m.t === "welcome")) as unknown as {
      snapshot: { sheet?: Record<string, { rows: unknown[]; cells: unknown[] }> };
    };
    assert.equal(wSeq.snapshot.sheet?.[WORKSPACE]?.rows.length, 8, "all 8 Sequence rows persisted");
    assert.equal(wSeq.snapshot.sheet?.[WORKSPACE]?.cells.length, 8, "all 8 Sequence cells persisted");

    const vDr = connectWs(
      s2.url,
      { t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, product: "draft", room: "doc:stress-draft/main", clientId: "v-dr", token: "stress-code", presence: { name: "V", color: "#000" } },
      open2,
    );
    await vDr.opened;
    const bDr = (await vDr.waitFor((m) => m.t === "draftBranches")) as unknown as {
      branches: unknown[];
    };
    assert.ok(bDr.branches.length >= 5, "main + all 4 Draft branches persisted");

    const vCh = connectWs(
      s2.url,
      { t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room: "project:stress-chat", clientId: "v-ch", token: "stress-code", presence: { name: "V", color: "#000" } },
      open2,
    );
    await vCh.opened;
    await vCh.waitFor((m) => m.t === "welcome");
    vCh.send({ t: "chatHistoryReq", limit: 20 });
    const cHist = (await vCh.waitFor((m) => m.t === "chatHistory")) as unknown as { messages: unknown[] };
    assert.equal(cHist.messages.length, 4, "all 4 chat messages survived restart");
  } finally {
    for (const w of open2) w.terminate();
    open2.clear();
    await s2.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
