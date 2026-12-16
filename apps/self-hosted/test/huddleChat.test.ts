import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type ChatMessage, type ServerMsg } from "@amalgative/protocol";
import { huddleControlRoom, type ChatStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";

const ADMIN = "admin-token-for-tests";
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; store: ChatStore }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-chat-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
  });
  try {
    await fn({
      http: server.url.replace(/^ws/, "http"),
      ws: server.url,
      store: server.manager.getPersistence() as unknown as ChatStore,
    });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await new Promise((r) => setTimeout(r, 30));
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function reqJson(url: string, method: "GET" | "POST", body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const r = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json() };
}

function controlClient(wsUrl: string, huddleId: string, token: string, clientId: string, name: string) {
  const frames: ServerMsg[] = [];
  const listeners = new Set<() => void>();
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("message", (d) => {
    frames.push(JSON.parse(d.toString()) as ServerMsg);
    for (const l of listeners) l();
  });
  const waitFor = (pred: (m: ServerMsg) => boolean, from = 0) =>
    new Promise<ServerMsg>((res, rej) => {
      const check = () => {
        const hit = frames.slice(from).find(pred);
        if (hit) { listeners.delete(check); clearTimeout(timer); res(hit); }
      };
      const timer = setTimeout(() => { listeners.delete(check); rej(new Error(`timeout; saw ${JSON.stringify(frames.slice(from))}`)); }, 3000);
      listeners.add(check);
      check();
    });
  const ready = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        schemaVersion: SCHEMA_VERSION,
        room: huddleControlRoom(huddleId),
        clientId,
        token,
        presence: { name, color: "#08f" },
      }));
      void waitFor((m) => m.t === "huddleState").then(() => res(), rej);
    });
  });
  return { ws, frames, ready, waitFor };
}

test("Huddle chat allows viewers while open, pushes via control WS, freezes when finished, and cleans up on delete", async () => {
  await withServer(async ({ http, ws, store }) => {
    const created = await reqJson(`${http}/huddles`, "POST", {
      title: "Coordination", identity: "host@x.example", mode: "open", openRole: "view",
    }, ADMIN);
    assert.equal(created.status, 201);
    const { huddleId, code, hostKey } = created.body as { huddleId: string; code: string; hostKey: string };

    const hostJoin = await reqJson(`${http}/huddles/join`, "POST", { code, identity: "host@x.example", hostKey });
    const viewerJoin = await reqJson(`${http}/huddles/join`, "POST", { code, identity: "viewer@x.example" });
    const hostTicket = hostJoin.body.ticket as string;
    const viewerTicket = viewerJoin.body.ticket as string;

    const hostWs = controlClient(ws, huddleId, hostTicket, "h1", "host@x.example");
    await hostWs.ready;

    // View-only attendee can still post chat while Huddle is open.
    const post1 = await reqJson(
      `${http}/huddles/${huddleId}/chat`,
      "POST",
      { id: "chat-1", body: "Please check detail 4", docId: "a-101", page: 1 },
      viewerTicket,
    );
    assert.equal(post1.status, 201);
    const live = (await hostWs.waitFor((m) => m.t === "chatMessage")) as { t: "chatMessage"; message: ChatMessage };
    assert.equal(live.message.id, "chat-1");
    assert.equal(live.message.sender, "viewer@x.example");
    assert.equal(live.message.docId, "a-101");
    assert.equal(live.message.page, 1);

    const list1 = await reqJson(`${http}/huddles/${huddleId}/chat`, "GET", undefined, hostTicket);
    assert.equal(list1.status, 200);
    assert.equal(list1.body.messages.length, 1);

    // Finishing the Huddle locks chat posting while history stays readable.
    const finishRes = await reqJson(`${http}/huddles/${huddleId}/finish`, "POST", {}, hostTicket);
    assert.equal(finishRes.status, 200);
    const completeRes = await reqJson(
      `${http}/huddles/${huddleId}/complete`,
      "POST",
      { artifacts: [] },
      hostTicket,
    );
    assert.equal(completeRes.status, 200);

    const postFinished = await reqJson(`${http}/huddles/${huddleId}/chat`, "POST", { body: "too late" }, viewerTicket);
    assert.equal(postFinished.status, 409);

    const listFinished = await reqJson(`${http}/huddles/${huddleId}/chat`, "GET", undefined, viewerTicket);
    assert.equal(listFinished.status, 200);
    assert.equal(listFinished.body.messages.length, 1);

    // Deleting the Huddle cleans up persisted chat rows.
    const delRes = await reqJson(`${http}/huddles/${huddleId}/delete`, "POST", {}, hostTicket);
    assert.equal(delRes.status, 200);
    const afterDelete = await store.listChatMessages(huddleControlRoom(huddleId));
    assert.equal(afterDelete.messages.length, 0);
  });
});
