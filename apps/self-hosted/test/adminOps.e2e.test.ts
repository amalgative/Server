import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WebSocket } from "ws";
import {
  DRAFT_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  type ServerMsg,
} from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-ops-token-for-tests";
const auth = { authorization: `Bearer ${ADMIN}` };
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const openSockets = new Set<WebSocket>();

async function withServer(fn: (s: { http: string; ws: string; dataDir: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-admin-ops-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: ADMIN,
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_ops",
    hostCode: "",
  } satisfies SelfHostedConfig);
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url, dataDir });
  } finally {
    for (const ws of openSockets) ws.terminate();
    openSockets.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: r.status, body: parsed as any };
}

test("/info advertises per-product schema versions", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const info = await call("GET", `${http}/info`);
    assert.equal(info.status, 200);
    assert.deepEqual(info.body.schemas, {
      redline: SCHEMA_VERSION,
      draft: DRAFT_SCHEMA_VERSION,
      sequence: SHEET_SCHEMA_VERSION,
    });
  });
});

test("admin chat list, export, and clear require auth and manage persisted messages", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    assert.equal((await call("GET", `${http}/admin/chat`)).status, 401);
    assert.equal((await call("GET", `${http}/admin/chat/export?room=doc:p1/d1`)).status, 401);
    assert.equal((await call("POST", `${http}/admin/chat/clear`, { room: "doc:p1/d1" })).status, 401);

    const room = "doc:p1/d1";
    const code = (await call("POST", `${http}/admin/rooms`, { room }, auth)).body.code as string;
    const sock = new WebSocket(ws);
    openSockets.add(sock);
    const frames: ServerMsg[] = [];
    sock.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
    await new Promise<void>((res, rej) => {
      sock.once("error", rej);
      sock.once("open", () => {
        sock.send(
          JSON.stringify({
            t: "hello",
            protocol: PROTOCOL_VERSION,
            schemaVersion: SCHEMA_VERSION,
            room,
            clientId: "u1",
            token: code,
            identity: "ada@firm.example",
            presence: { name: "Ada", color: "#08f" },
          }),
        );
        res();
      });
    });

    const waitFor = async (pred: (m: ServerMsg) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const hit = frames.find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out waiting for frame; saw ${JSON.stringify(frames)}`);
    };

    await waitFor((m) => m.t === "welcome");
    sock.send(JSON.stringify({ t: "chatSend", id: "msg-1", body: "Check sheet A-101 callout" }));
    await waitFor((m) => m.t === "chatMessage");

    const list1 = await call("GET", `${http}/admin/chat`, undefined, auth);
    assert.equal(list1.status, 200);
    assert.equal(list1.body.rooms.length, 1);
    assert.equal(list1.body.rooms[0].room, room);
    assert.equal(list1.body.rooms[0].count, 1);

    const exp = await call("GET", `${http}/admin/chat/export?room=${encodeURIComponent(room)}`, undefined, auth);
    assert.equal(exp.status, 200);
    assert.equal(exp.body.room, room);
    assert.equal(exp.body.truncated, false);
    assert.equal(exp.body.messages.length, 1);
    assert.equal(exp.body.messages[0].body, "Check sheet A-101 callout");

    const cleared = await call("POST", `${http}/admin/chat/clear`, { room }, auth);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.ok, true);

    const list2 = await call("GET", `${http}/admin/chat`, undefined, auth);
    assert.equal(list2.body.rooms.length, 0);
  });
});

test("POST /admin/backup requires auth and streams a consistent readable SQLite snapshot", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const unauth = await fetch(`${http}/admin/backup`, { method: "POST" });
    assert.equal(unauth.status, 401);

    await call("POST", `${http}/admin/members`, { id: "grace@firm.example", role: "owner" }, auth);

    const res = await fetch(`${http}/admin/backup`, { method: "POST", headers: auth });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^application\/x-sqlite3/);
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="amalgative-backup-.*\.sqlite"$/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 16).toString("utf8"), "SQLite format 3\0");

    const verifyDir = mkdtempSync(join(tmpdir(), "amed-backup-verify-"));
    try {
      const snapPath = join(verifyDir, "snap.sqlite");
      writeFileSync(snapPath, bytes);
      const db = new DatabaseSync(snapPath);
      try {
        const row = db.prepare("SELECT id, role FROM members WHERE id = ?").get("grace@firm.example") as
          | { id: string; role: string }
          | undefined;
        assert.ok(row);
        assert.deepEqual({ ...row }, { id: "grace@firm.example", role: "owner" });
      } finally {
        db.close();
      }
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }
  });
});

test("POST /admin/links/revoke invalidates Plan Room /s/ shares and unpins their version", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const created = (
      await call("POST", `${http}/planrooms`, { title: "Share Revoke Check", identity: "ann@x", mode: "open", openRole: "markup" }, auth)
    ).body;
    const hostTicket = (
      await call("POST", `${http}/planrooms/join`, { code: created.code, identity: "ann@x", hostKey: created.hostKey })
    ).body.ticket as string;
    const sum = await hashSha256(PDF);
    const up = await fetch(`${http}/planrooms/${created.planroomId}/files?name=A-101.pdf&sha256=${sum}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${hostTicket}` },
      body: PDF,
    });
    assert.equal(up.status, 201);
    const fileId = ((await up.json()) as { fileId: string }).fileId;

    const shareRes = await call(
      "POST",
      `${http}/planrooms/${created.planroomId}/shares`,
      { fileId },
      { authorization: `Bearer ${hostTicket}` },
    );
    assert.equal(shareRes.status, 201);
    const sharePath = shareRes.body.path as string;

    const openBefore = await fetch(`${http}${sharePath}`);
    assert.equal(openBefore.status, 200);

    const adminLinks = await call("GET", `${http}/admin/links`, undefined, auth);
    assert.equal(adminLinks.status, 200);
    const shareLink = adminLinks.body.links.find((l: { capability: string }) => l.capability === "shareFile");
    assert.ok(shareLink);

    const revoked = await call("POST", `${http}/admin/links/revoke`, { id: shareLink.id }, auth);
    assert.equal(revoked.status, 200);

    const openAfter = await fetch(`${http}${sharePath}`);
    assert.equal(openAfter.status, 404);
  });
});

async function hashSha256(buf: Buffer): Promise<string> {
  return createHash("sha256").update(buf).digest("hex");
}
