/**
 * Shared by the Plan Room e2e tests: a real self-hosted server on a temp directory, HTTP
 * helpers, and a WebSocket client that queues frames. Not a test file itself.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type Markup, type MarkupOp, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer, type ServerHandle } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

export const ADMIN = "admin-token-for-tests";
export const pdf = (tag: string): Buffer => Buffer.from(`%PDF-1.4\n% ${tag}\n%%EOF\n`, "latin1");
export const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const openSockets = new Set<WebSocket>();

export interface Srv { http: string; ws: string; dataDir: string; handle: ServerHandle }

export async function withServer(fn: (s: Srv) => Promise<void>, over: Partial<SelfHostedConfig> = {}): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-planroom-e2e-"));
  const handle = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
    ...over,
  });
  try {
    await fn({ http: handle.url.replace(/^ws/, "http"), ws: handle.url, dataDir, handle });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await handle.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

export async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}
export async function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, { headers });
  const text = await r.text();
  let body: unknown = text;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, body };
}
export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** A Plan Room, its host's ticket, and a way to join others. */
export async function planroom(http: string, opts: Record<string, unknown> = {}) {
  const c = await post(`${http}/planrooms`, { title: "Tower A", identity: "ann@x", mode: "open", ...opts }, { authorization: `Bearer ${ADMIN}` });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  const host = await post(`${http}/planrooms/join`, { code: c.body.code, identity: "ann@x", hostKey: c.body.hostKey, ...(opts.password ? { password: opts.password } : {}) });
  assert.equal(host.status, 200, JSON.stringify(host.body));
  const id = c.body.planroomId as string;
  return {
    id,
    code: c.body.code as string,
    hostKey: c.body.hostKey as string,
    host: host.body.ticket as string,
    join: async (identity: string, extra: Record<string, unknown> = {}) => {
      const r = await post(`${http}/planrooms/join`, { code: c.body.code, identity, ...extra });
      assert.equal(r.status, 200, `${identity} could not join: ${JSON.stringify(r.body)}`);
      return r.body.ticket as string;
    },
    url: (path = "") => `${http}/planrooms/${id}${path}`,
  };
}

/** PUT a new file. Sends the right hash unless told otherwise. */
export function upload(http: string, planroomId: string, ticket: string, name: string, body: Buffer, opts: { folder?: string; hash?: string | null; note?: string } = {}) {
  const q = new URLSearchParams({ name, ...(opts.folder ? { folder: opts.folder } : {}), ...(opts.hash === null ? {} : { sha256: opts.hash ?? sha(body) }), ...(opts.note ? { note: opts.note } : {}) });
  return fetch(`${http}/planrooms/${planroomId}/files?${q}`, { method: "PUT", headers: bearer(ticket), body });
}

export async function addFile(http: string, planroomId: string, ticket: string, name: string, body: Buffer, folder?: string): Promise<string> {
  const r = await upload(http, planroomId, ticket, name, body, folder ? { folder } : {});
  const j = (await r.json()) as { fileId: string };
  assert.equal(r.status, 201, JSON.stringify(j));
  return j.fileId;
}

export interface Conn { first: ServerMsg; ws: WebSocket; next: () => Promise<ServerMsg>; closed: Promise<number> }

export function connect(wsUrl: string, room: string, token: string, clientId: string): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    openSockets.add(ws);
    const queue: ServerMsg[] = [];
    const waiters: ((m: ServerMsg) => void)[] = [];
    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as ServerMsg;
      const w = waiters.shift();
      if (w) w(m);
      else queue.push(m);
    });
    const next = () =>
      new Promise<ServerMsg>((res, rej) => {
        const q = queue.shift();
        if (q) return res(q);
        const timer = setTimeout(() => rej(new Error("timeout")), 2000);
        waiters.push((m) => { clearTimeout(timer); res(m); });
      });
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room, clientId, token, presence: { name: clientId, color: "#08f" } }));
      next().then((first) => resolve({ first, ws, next, closed }), reject);
    });
  });
}

export const put = (docId: string, id: string, author: string): MarkupOp => {
  const ts = Date.now();
  return {
    kind: "put", docId, ts, author,
    markup: { id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null, fillOpacity: 1, lineStyle: "solid", author, createdAt: ts, subject: "Rect", x: 0, y: 0, width: 5, height: 5 } as Markup,
  };
};

/** The next frame of a given kind, skipping presence and the like. */
export async function nextOf(c: { next: () => Promise<ServerMsg> }, t: string): Promise<ServerMsg> {
  for (let i = 0; i < 20; i++) {
    const m = await c.next();
    if (m.t === t) return m;
  }
  throw new Error(`no ${t} frame`);
}

/** Send one markup op on a connection. The SENDER never hears it back — observe on another. */
export function sendOp(c: Conn, docId: string, markupId: string, author: string): void {
  c.ws.send(JSON.stringify({ t: "op", ops: [put(docId, markupId, author)] }));
}
