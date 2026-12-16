import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  type HistoryEntry,
  type ServerMsg,
} from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "seq-owner-admin-token";
const adminAuth = { authorization: `Bearer ${ADMIN}` };
const WORKSPACE = "wsp_seq_owner";
const openSockets = new Set<WebSocket>();

function baseConfig(dataDir: string): SelfHostedConfig {
  return {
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
    workspaceId: WORKSPACE,
    hostCode: "",
  };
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

function connectWs(url: string, hello: Record<string, unknown>) {
  const frames: ServerMsg[] = [];
  const ws = new WebSocket(url);
  openSockets.add(ws);
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
  const opened = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify(hello));
      res();
    });
  });
  const waitFor = async (pred: (m: ServerMsg) => boolean, from = 0): Promise<ServerMsg> => {
    for (let i = 0; i < 120; i++) {
      const hit = frames.slice(from).find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for frame; saw ${JSON.stringify(frames.slice(from))}`);
  };
  return { ws, frames, opened, waitFor, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

test("scoped workspace-owner tokens authorize Sequence routes, exclude server admin routes, and revoke cleanly", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-seq-owner-"));
  const server = await startSelfHostedServer(baseConfig(dataDir));
  try {
    const http = server.url.replace(/^ws/, "http");

    assert.equal((await call("POST", `${http}/admin/owner-tokens`, { label: "PM" })).status, 401);

    const minted = await call("POST", `${http}/admin/owner-tokens`, { label: "Sequence PM" }, adminAuth);
    assert.equal(minted.status, 201);
    const ownerToken = minted.body.token as string;
    assert.match(ownerToken, /^amw_/);
    const ownerAuth = { authorization: `Bearer ${ownerToken}` };

    const listed = await call("GET", `${http}/admin/owner-tokens`, undefined, adminAuth);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.tokens.length, 1);
    assert.equal(JSON.stringify(listed.body).includes(ownerToken), false, "owner token must not be retrievable after mint");

    // Owner token succeeds on permissions, links, and /workspace/sheets
    const permPut = await call(
      "PUT",
      `${http}/admin/permissions`,
      {
        workspaceId: WORKSPACE,
        assignments: [
          { id: "a1", principal: { kind: "user", id: "pm@firm.example" }, role: "owner", scope: "workspace", objectId: "" },
          { id: "a2", principal: { kind: "user", id: "sub@firm.example" }, role: "editor", scope: "sheet", objectId: "sh1" },
        ],
        groups: [],
        dynamicViews: [],
      },
      ownerAuth,
    );
    assert.equal(permPut.status, 200);
    assert.equal(permPut.body.assignments, 2);

    const permGet = await call("GET", `${http}/admin/permissions`, undefined, ownerAuth);
    assert.equal(permGet.status, 200);
    assert.equal(permGet.body.model.assignments.length, 2);

    const mintedLink = await call(
      "POST",
      `${http}/admin/links`,
      {
        capability: "viewSheet",
        targetId: "sh1",
        createdBy: "pm@firm.example",
        contentType: "application/pdf",
        bytesBase64: Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64"),
      },
      ownerAuth,
    );
    assert.equal(mintedLink.status, 201);

    const linksList = await call("GET", `${http}/admin/links`, undefined, ownerAuth);
    assert.equal(linksList.status, 200);
    assert.equal(linksList.body.links.length, 1);

    const revokeLink = await call("POST", `${http}/admin/links/revoke`, { id: mintedLink.body.id }, ownerAuth);
    assert.equal(revokeLink.status, 200);

    const wsSheets = await call("GET", `${http}/workspace/sheets`, undefined, ownerAuth);
    assert.equal(wsSheets.status, 200);
    assert.equal(wsSheets.body.workspaceId, WORKSPACE);
    assert.ok(Array.isArray(wsSheets.body.sheets));

    // Scoped owner token is REFUSED (401) on server-wide admin routes
    for (const [method, path, body] of [
      ["GET", "/admin/state", undefined],
      ["POST", "/admin/backup", undefined],
      ["GET", "/admin/huddles", undefined],
      ["GET", "/admin/owner-tokens", undefined],
      ["POST", "/admin/owner-tokens", { label: "Escalation" }],
    ] as const) {
      const denied = await call(method, `${http}${path}`, body, ownerAuth);
      assert.equal(denied.status, 401, `scoped token should be denied on ${method} ${path}`);
    }

    // Revoke scoped token and confirm immediate denial on /admin/permissions
    const revoked = await call("POST", `${http}/admin/owner-tokens/revoke`, { id: minted.body.id }, adminAuth);
    assert.equal(revoked.status, 200);
    assert.equal((await call("GET", `${http}/admin/permissions`, undefined, ownerAuth)).status, 401);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("durable sheet_history survives server restart, paginates with before/hasMore, and discovers sheets", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-seq-history-"));
  const room = "project:p-history";
  const sheetId = WORKSPACE;

  const s1 = await startSelfHostedServer(baseConfig(dataDir));
  try {
    const http1 = s1.url.replace(/^ws/, "http");
    await call(
      "PUT",
      `${http1}/admin/permissions`,
      {
        workspaceId: WORKSPACE,
        assignments: [
          { id: "pm", principal: { kind: "user", id: "pm@firm.example" }, role: "owner", scope: "workspace", objectId: "" },
        ],
        groups: [],
        dynamicViews: [
          {
            id: "v-sub",
            name: "SubView",
            rows: { combinator: "and", conditions: [] },
            columnIds: ["name"],
            editableColumnIds: [],
            principals: [{ kind: "user", id: "sub@firm.example" }],
          },
        ],
      },
      adminAuth,
    );

    const pm = connectWs(s1.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room,
      clientId: "pm1",
      token: "",
      identity: "pm@firm.example",
      presence: { name: "PM", color: "#08f" },
    });
    await pm.opened;
    await pm.waitFor((m) => m.t === "welcome");

    pm.send({ t: "sheetColumns", sheetId, derivedColumnIds: [] });
    pm.send({
      t: "sheetOp",
      ops: [
        { kind: "row", sheetId, rowId: "r1", parentId: null, order: "a0", ts: 100, author: "pm@firm.example" },
        { kind: "cell", sheetId, rowId: "r1", columnId: "name", value: "Pour 1", ts: 100, author: "pm@firm.example" },
      ],
    });
    await new Promise((r) => setTimeout(r, 15));
    pm.send({ t: "sheetOp", ops: [{ kind: "cell", sheetId, rowId: "r1", columnId: "pct", value: 10, ts: 200, author: "pm@firm.example" }] });
    await new Promise((r) => setTimeout(r, 15));
    pm.send({ t: "sheetOp", ops: [{ kind: "cell", sheetId, rowId: "r1", columnId: "pct", value: 25, ts: 300, author: "pm@firm.example" }] });
    await new Promise((r) => setTimeout(r, 15));
    pm.send({ t: "sheetOp", ops: [{ kind: "cell", sheetId, rowId: "r1", columnId: "pct", value: 50, ts: 400, author: "pm@firm.example" }] });
    const beforeHist = pm.frames.length;
    pm.send({ t: "sheetHistoryReq", sheetId, limit: 10 });
    const h1 = (await pm.waitFor((m) => m.t === "sheetHistory", beforeHist)) as { t: "sheetHistory"; total: number };
    assert.equal(h1.total, 5);
    await new Promise((r) => setTimeout(r, 50));

    const discovered = await call("GET", `${http1}/workspace/sheets`, undefined, adminAuth);
    assert.equal(discovered.status, 200);
    const entry = discovered.body.sheets.find((x: { roomId: string }) => x.roomId === room);
    if (entry) assert.ok(entry.sheetIds.includes(sheetId));
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s1.close();
  }

  // Restart on the same dataDir — SQLite snapshot + sheet_history persist cleanly
  const s2 = await startSelfHostedServer(baseConfig(dataDir));
  try {
    const http2 = s2.url.replace(/^ws/, "http");
    const discovered2 = await call("GET", `${http2}/workspace/sheets`, undefined, adminAuth);
    assert.equal(discovered2.status, 200);
    const found = discovered2.body.sheets.find((x: { roomId: string }) => x.roomId === room);
    assert.ok(found, "sheet room discovered from SQLite after restart");
    assert.deepEqual(found.sheetIds, [sheetId]);

    const pm2 = connectWs(s2.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room,
      clientId: "pm2",
      token: "",
      identity: "pm@firm.example",
      presence: { name: "PM", color: "#08f" },
    });
    await pm2.opened;
    await pm2.waitFor((m) => m.t === "welcome");

    pm2.send({ t: "sheetHistoryReq", sheetId, limit: 2 });
    const p1 = (await pm2.waitFor((m) => m.t === "sheetHistory")) as {
      t: "sheetHistory";
      entries: HistoryEntry[];
      total: number;
      hasMore?: boolean;
    };
    assert.equal(p1.entries.length, 2);
    assert.equal(p1.total, 5);
    assert.equal(p1.hasMore, true);
    assert.equal((p1.entries[0] as { after?: unknown }).after, 50);
    assert.equal((p1.entries[1] as { after?: unknown }).after, 25);

    const beforeCursor = p1.entries[1]!.at;
    const from2 = pm2.frames.length;
    pm2.send({ t: "sheetHistoryReq", sheetId, limit: 5, before: beforeCursor });
    const p2 = (await pm2.waitFor((m) => m.t === "sheetHistory", from2)) as {
      t: "sheetHistory";
      entries: HistoryEntry[];
      total: number;
      hasMore?: boolean;
    };
    assert.equal(p2.total, 5);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.entries.length, 3);
    assert.equal((p2.entries[0] as { after?: unknown }).after, 10);
    assert.ok(p2.entries.every((e) => e.at < beforeCursor));

    // Narrowed reader only sees `name`/row entries (`total: 2`), never `pct`
    const sub2 = connectWs(s2.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room,
      clientId: "sub2",
      token: "",
      identity: "sub@firm.example",
      presence: { name: "Sub", color: "#f80" },
    });
    await sub2.opened;
    await sub2.waitFor((m) => m.t === "welcome");
    sub2.send({ t: "sheetHistoryReq", sheetId, limit: 10 });
    const subHist = (await sub2.waitFor((m) => m.t === "sheetHistory")) as {
      t: "sheetHistory";
      entries: HistoryEntry[];
      total: number;
    };
    assert.equal(subHist.total, 2);
    assert.equal(subHist.entries.some((e) => e.columnId === "pct"), false);
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s2.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
