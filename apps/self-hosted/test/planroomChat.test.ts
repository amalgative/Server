import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, planroomControlRoom, type ChatMessage, type ServerMsg } from "@amalgative/protocol";
import { type ChatStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";

const ADMIN = "admin-token-for-planroom-chat-tests";
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; store: ChatStore }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-planroom-chat-"));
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

function controlClient(wsUrl: string, planroomId: string, token: string, clientId: string, name: string) {
  const frames: ServerMsg[] = [];
  const listeners = new Set<() => void>();
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("close", () => openSockets.delete(ws));
  ws.on("message", (d) => {
    frames.push(JSON.parse(d.toString()) as ServerMsg);
    for (const fn of [...listeners]) fn();
  });
  const ready = new Promise<void>((res, rej) => {
    ws.on("open", () => {
      ws.send(JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        schemaVersion: SCHEMA_VERSION,
        room: planroomControlRoom(planroomId),
        clientId,
        token,
        presence: { name, color: "#cc3333" },
      }));
    });
    ws.on("error", rej);
    const check = () => { if (frames.some((f) => f.t === "welcome")) { listeners.delete(check); res(); } };
    listeners.add(check);
  });
  const waitFor = (pred: (m: ServerMsg) => boolean, ms = 3000) =>
    new Promise<ServerMsg>((res, rej) => {
      const hit = frames.find(pred);
      if (hit) return res(hit);
      const timer = setTimeout(() => { listeners.delete(check); rej(new Error("timeout waiting for frame")); }, ms);
      const check = () => {
        const m = frames.find(pred);
        if (m) { clearTimeout(timer); listeners.delete(check); res(m); }
      };
      listeners.add(check);
    });
  return { ws, ready, waitFor, frames };
}

test("Plan Room chat allows viewers, pushes replyTo via control WS, paginates, and cleans up on delete", async () => {
  await withServer(async ({ http, ws, store }) => {
    const cr = await reqJson(`${http}/planrooms`, "POST", {
      title: "Project Set", identity: "host@x.example", mode: "open", openRole: "view",
    }, ADMIN);
    assert.equal(cr.status, 201);
    const { planroomId, code, hostKey } = cr.body;

    const hostJoin = await reqJson(`${http}/planrooms/join`, "POST", { code, identity: "host@x.example", hostKey });
    assert.equal(hostJoin.status, 200);
    const viewerJoin = await reqJson(`${http}/planrooms/join`, "POST", { code, identity: "viewer@x.example" });
    assert.equal(viewerJoin.status, 200);

    const hostWs = controlClient(ws, planroomId, hostJoin.body.ticket, "c-host", "Host");
    await hostWs.ready;

    // Viewer posts a message referencing a file & page.
    const post1 = await reqJson(
      `${http}/planrooms/${planroomId}/chat`,
      "POST",
      { id: "pr-chat-1", body: "Please check detail callout", docId: "f-abcdefghijkl", page: 2 },
      viewerJoin.body.ticket,
    );
    assert.equal(post1.status, 201);
    assert.equal(post1.body.message.id, "pr-chat-1");

    const live = (await hostWs.waitFor((m) => m.t === "chatMessage")) as { t: "chatMessage"; message: ChatMessage };
    assert.equal(live.message.id, "pr-chat-1");
    assert.equal(live.message.docId, "f-abcdefghijkl");
    assert.equal(live.message.page, 2);

    // Ensure distinct millisecond timestamp for cursor pagination (`before`).
    await new Promise((r) => setTimeout(r, 5));

    // Host replies with replyTo over WS chatSend too.
    hostWs.ws.send(JSON.stringify({
      t: "chatSend",
      id: "pr-chat-2",
      body: "Fixed in v2",
      replyTo: "pr-chat-1",
    }));
    const replyLive = (await hostWs.waitFor((m) => m.t === "chatMessage" && m.message.id === "pr-chat-2")) as { t: "chatMessage"; message: ChatMessage };
    assert.equal(replyLive.message.replyTo, "pr-chat-1");

    // Pagination check (limit=1 returns latest + hasMore=true, before loads older).
    const page1 = await reqJson(`${http}/planrooms/${planroomId}/chat?limit=1`, "GET", undefined, viewerJoin.body.ticket);
    assert.equal(page1.status, 200);
    assert.equal(page1.body.messages.length, 1);
    assert.equal(page1.body.hasMore, true);
    assert.equal(page1.body.messages[0].id, "pr-chat-2");

    const page2 = await reqJson(
      `${http}/planrooms/${planroomId}/chat?before=${page1.body.messages[0].at}&limit=10`,
      "GET",
      undefined,
      viewerJoin.body.ticket,
    );
    assert.equal(page2.status, 200);
    assert.equal(page2.body.messages.length, 1);
    assert.equal(page2.body.messages[0].id, "pr-chat-1");

    // Deleting the Plan Room clears its chat rows.
    const delRes = await reqJson(`${http}/planrooms/${planroomId}/delete`, "POST", {}, hostJoin.body.ticket);
    assert.equal(delRes.status, 200);
    const afterDelete = await store.listChatMessages(planroomControlRoom(planroomId));
    assert.equal(afterDelete.messages.length, 0);
  });
});
