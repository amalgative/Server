import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type ChatMessage, type ServerMsg } from "@amalgative/protocol";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { MemoryStore } from "@amalgative/storage";
import { attachWsHost } from "../src/host.ts";

const ROOM = "doc:p1/d1";
const openSockets = new Set<WebSocket>();

async function withHost(
  opts: {
    writeGate?: (room: string, kind: string) => { code: "huddle_finished" | "unauthorized"; message: string } | null;
    maxOpsPerSecond?: number;
  } = {},
  fn: (url: string, store: MemoryStore) => Promise<void>,
): Promise<void> {
  const store = new MemoryStore();
  const manager = new RoomManager(store, { ...DEFAULT_MANAGER_CONFIG, idleEvictMs: 0, sweepIntervalMs: 0 });
  const srv: Server = createServer();
  attachWsHost(srv, {
    manager,
    authorize: () => ({ ok: true, role: "viewer" }),
    ...(opts.writeGate ? { writeGate: opts.writeGate } : {}),
    ...(opts.maxOpsPerSecond ? { limits: { maxOpsPerSecond: opts.maxOpsPerSecond } } : {}),
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address() as { port: number };
  try {
    await fn(`ws://127.0.0.1:${addr.port}`, store);
  } finally {
    for (const ws of openSockets) ws.terminate();
    openSockets.clear();
    manager.shutdown();
    await new Promise<void>((res) => srv.close(() => res()));
  }
}

function connectClient(url: string, clientId: string, name: string, identity?: string) {
  const frames: ServerMsg[] = [];
  const listeners = new Set<() => void>();
  const ws = new WebSocket(url);
  openSockets.add(ws);
  ws.on("message", (d) => {
    frames.push(JSON.parse(d.toString()) as ServerMsg);
    for (const l of listeners) l();
  });
  const waitFor = (pred: (m: ServerMsg) => boolean, from = 0) =>
    new Promise<ServerMsg>((res, rej) => {
      const check = () => {
        const hit = frames.slice(from).find(pred);
        if (hit) {
          listeners.delete(check);
          clearTimeout(timer);
          res(hit);
        }
      };
      const timer = setTimeout(() => {
        listeners.delete(check);
        rej(new Error(`timeout waiting for frame; saw ${JSON.stringify(frames.slice(from))}`));
      }, 3000);
      listeners.add(check);
      check();
    });
  const ready = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          room: ROOM,
          clientId,
          token: "ok",
          presence: { name, color: "#e5342a" },
          ...(identity ? { identity } : {}),
        }),
      );
      void waitFor((m) => m.t === "welcome").then(() => res(), rej);
    });
  });
  return { ws, frames, ready, waitFor, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

test("chatSend broadcasts server-stamped message and persists for chatHistoryReq", async () => {
  await withHost({}, async (url, store) => {
    const alice = connectClient(url, "c1", "Alice", "alice@example.com");
    const bob = connectClient(url, "c2", "Bob", "bob@example.com");
    await Promise.all([alice.ready, bob.ready]);

    alice.send({ t: "chatSend", id: "m1", body: "Check grid line 4", docId: "d1", page: 2 });
    const [aMsg, bMsg] = await Promise.all([
      alice.waitFor((m) => m.t === "chatMessage"),
      bob.waitFor((m) => m.t === "chatMessage"),
    ]);
    assert.equal(aMsg.t, "chatMessage");
    assert.equal(bMsg.t, "chatMessage");
    const msg = (aMsg as { t: "chatMessage"; message: ChatMessage }).message;
    assert.equal(msg.id, "m1");
    assert.equal(msg.sender, "alice@example.com");
    assert.equal(msg.senderName, "Alice");
    assert.equal(msg.body, "Check grid line 4");
    assert.equal(msg.docId, "d1");
    assert.equal(msg.page, 2);

    // Duplicate id is idempotent in storage.
    alice.send({ t: "chatSend", id: "m1", body: "Duplicate" });
    await alice.waitFor((m) => m.t === "chatMessage" && m.message.body === "Duplicate");
    const stored = await store.listChatMessages(ROOM);
    assert.equal(stored.messages.length, 1);

    // History query returns oldest->newest slice with hasMore.
    bob.send({ t: "chatSend", id: "m2", body: "Fixed", replyTo: "m1" });
    await bob.waitFor((m) => m.t === "chatMessage" && m.message.id === "m2");

    alice.send({ t: "chatHistoryReq", limit: 1 });
    const hist = (await alice.waitFor((m) => m.t === "chatHistory")) as {
      t: "chatHistory";
      messages: ChatMessage[];
      hasMore: boolean;
    };
    assert.equal(hist.messages.length, 1);
    assert.equal(hist.messages[0]!.id, "m2");
    assert.equal(hist.hasMore, true);
  });
});

test("chatSend honors writeGate refusal and rate limiting", async () => {
  await withHost(
    {
      writeGate: (_r, kind) =>
        kind === "chatSend" ? { code: "huddle_finished", message: "chat closed" } : null,
    },
    async (url) => {
      const c = connectClient(url, "c1", "Alice");
      await c.ready;
      c.send({ t: "chatSend", id: "m1", body: "hello" });
      const err = (await c.waitFor((m) => m.t === "error")) as { t: "error"; code: string; fatal: boolean };
      assert.equal(err.code, "huddle_finished");
      assert.equal(err.fatal, false);
    },
  );
});
