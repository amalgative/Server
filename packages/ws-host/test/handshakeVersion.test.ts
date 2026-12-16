import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import {
  DRAFT_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  type ServerMsg,
} from "@amalgative/protocol";
import { DEFAULT_MANAGER_CONFIG, RoomManager } from "@amalgative/sync-core";
import { MemoryStore } from "@amalgative/storage";
import { attachWsHost } from "../src/host.ts";

const openSockets = new Set<WebSocket>();

async function withHost(fn: (url: string) => Promise<void>): Promise<void> {
  const store = new MemoryStore();
  const manager = new RoomManager(store, { ...DEFAULT_MANAGER_CONFIG, idleEvictMs: 0, sweepIntervalMs: 0 });
  const srv: Server = createServer();
  attachWsHost(srv, { manager, authorize: () => ({ ok: true, role: "editor" }) });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address() as { port: number };
  try {
    await fn(`ws://127.0.0.1:${addr.port}`);
  } finally {
    for (const ws of openSockets) ws.terminate();
    openSockets.clear();
    manager.shutdown();
    await new Promise<void>((res) => srv.close(() => res()));
  }
}

async function sendHello(url: string, hello: Record<string, unknown>): Promise<ServerMsg> {
  const ws = new WebSocket(url);
  openSockets.add(ws);
  return new Promise<ServerMsg>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("message", (d) => resolve(JSON.parse(d.toString()) as ServerMsg));
    ws.once("open", () => ws.send(JSON.stringify(hello)));
  });
}

test("WS handshake accepts legacy hello, matching product versions, and rejects mismatched product major", async () => {
  await withHost(async (url) => {
    const legacy = await sendHello(url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: "1.0.0",
      room: "doc:p1/d1",
      clientId: "c-legacy",
      token: "",
      presence: { name: "Legacy", color: "#08f" },
    });
    assert.equal(legacy.t, "welcome");

    const draftOk = await sendHello(url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      productSchemaVersion: DRAFT_SCHEMA_VERSION,
      room: "doc:p1/d2",
      clientId: "c-draft",
      token: "",
      presence: { name: "Draft", color: "#08f" },
    });
    assert.equal(draftOk.t, "welcome");

    const seqOk = await sendHello(url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room: "doc:p1/s1",
      clientId: "c-seq",
      token: "",
      presence: { name: "Seq", color: "#08f" },
    });
    assert.equal(seqOk.t, "welcome");

    const draftBad = await sendHello(url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      productSchemaVersion: "2.0.0",
      room: "doc:p1/d2",
      clientId: "c-draft-bad",
      token: "",
      presence: { name: "DraftBad", color: "#f00" },
    });
    assert.equal(draftBad.t, "error");
    if (draftBad.t === "error") {
      assert.equal(draftBad.code, "schema_mismatch");
      assert.equal(draftBad.fatal, true);
      assert.match(draftBad.message, /\bdraft\b/);
    }
  });
});
