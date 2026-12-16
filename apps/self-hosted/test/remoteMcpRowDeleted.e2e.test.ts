import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  SHEET_SCHEMA_VERSION,
  type ServerMsg,
} from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "mcp-row-deleted-e2e-token";
const WORKSPACE = "wsp_mcp_e2e";
const ROOM = "project:p1";
const SHEET = WORKSPACE;

async function withServer(fn: (s: { http: string; ws: string }) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-mcp-e2e-"));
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
    workspaceId: WORKSPACE,
    hostCode: "",
  } satisfies SelfHostedConfig);
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url });
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function mcp(http: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${http}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

function parseMcpText(res: { body: Record<string, unknown> }): unknown {
  const result = res.body.result as { content: { text: string }[] };
  return JSON.parse(result.content[0]!.text);
}

test("live HTTP POST /mcp and WebSocket enforce dynamic views, viewer read-only, and row-deleted", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const adminAuth = { authorization: `Bearer ${ADMIN}` };

    // 1. Unauthenticated POST /mcp is rejected with 401
    const unauth = await mcp(http, { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(unauth.status, 401);

    // 2. Upload workspace permission model: alice (editor), bob (viewer), sub1 (dynamic view r1/c1 only)
    const permsRes = await fetch(`${http}/admin/permissions`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...adminAuth },
      body: JSON.stringify({
        workspaceId: WORKSPACE,
        assignments: [
          { id: "a1", principal: { kind: "user", id: "alice" }, role: "editor", scope: "workspace", objectId: "" },
          { id: "a2", principal: { kind: "user", id: "bob" }, role: "viewer", scope: "workspace", objectId: "" },
        ],
        groups: [],
        dynamicViews: [
          {
            id: "dv1",
            name: "Subcontractor",
            rows: { combinator: "and", conditions: [{ columnId: "c1", op: "equals", value: "Visible" }] },
            columnIds: ["c1"],
            editableColumnIds: [],
            principals: [{ kind: "user", id: "sub1" }],
          },
        ],
      }),
    });
    assert.equal(permsRes.status, 200);

    // 3. Connect alice and bob over WebSocket to create rows and delete r2
    const roomRes = await fetch(`${http}/admin/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", ...adminAuth },
      body: JSON.stringify({ room: ROOM }),
    });
    const code = ((await roomRes.json()) as { code: string }).code;

    const connectWs = async (clientId: string, identity: string) => {
      const sock = new WebSocket(ws);
      const frames: ServerMsg[] = [];
      sock.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
      await new Promise<void>((res, rej) => {
        sock.once("error", rej);
        sock.once("open", () => {
          sock.send(
            JSON.stringify({
              t: "hello",
              protocol: PROTOCOL_VERSION,
              schemaVersion: SHEET_SCHEMA_VERSION,
              room: ROOM,
              clientId,
              token: code,
              identity,
              presence: { name: identity, color: "#22c55e" },
            }),
          );
          res();
        });
      });
      const next = async (pred: (m: ServerMsg) => boolean) => {
        const start = frames.length;
        for (let i = 0; i < 100; i++) {
          const hit = frames.slice(start).find(pred) ?? frames.find(pred);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`timeout waiting for WS frame (${identity}); saw ${JSON.stringify(frames)}`);
      };
      await next((m) => m.t === "welcome");
      return { sock, frames, next };
    };

    const aliceWs = await connectWs("c_alice", "alice");
    const bobWs = await connectWs("c_bob", "bob");
    try {
      aliceWs.sock.send(JSON.stringify({ t: "sheetColumns", sheetId: SHEET, derivedColumnIds: [] }));
      aliceWs.sock.send(
        JSON.stringify({
          t: "sheetOp",
          ops: [
            { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "a0", ts: 10, author: "alice" },
            { kind: "row", sheetId: SHEET, rowId: "r2", parentId: null, order: "a1", ts: 11, author: "alice" },
            { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Visible", ts: 12, author: "alice" },
            { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c2", value: "HiddenCol", ts: 13, author: "alice" },
            { kind: "cell", sheetId: SHEET, rowId: "r2", columnId: "c1", value: "HiddenRow", ts: 14, author: "alice" },
            { kind: "rowDelete", sheetId: SHEET, rowId: "r2", ts: 15, author: "alice" },
          ],
        }),
      );
      await bobWs.next((m) => m.t === "sheetOp");

      // 4. Stale WS write to deleted row r2 is refused `row-deleted`
      aliceWs.sock.send(
        JSON.stringify({
          t: "sheetOp",
          ops: [{ kind: "cell", sheetId: SHEET, rowId: "r2", columnId: "c1", value: "Ghost", ts: 16, author: "alice" }],
        }),
      );
      const refused = await aliceWs.next((m) => m.t === "sheetRefused");
      assert.equal(refused.t, "sheetRefused");
      if (refused.t === "sheetRefused") {
        assert.deepEqual(refused.refused.map((x) => x.reason), ["row-deleted"]);
      }
    } finally {
      aliceWs.sock.terminate();
      bobWs.sock.terminate();
    }

    // 5. Dynamic-view recipient (sub1) via POST /mcp sees ONLY r1:c1
    const subSnap = await mcp(
      http,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sheet.readSnapshot", arguments: { roomId: ROOM, sheetId: SHEET } } },
      { ...adminAuth, "x-amalgative-identity": "sub1" },
    );
    assert.equal(subSnap.status, 200);
    const snapData = parseMcpText(subSnap) as Record<string, { cells: { rowId: string; columnId: string }[] }>;
    assert.deepEqual(
      snapData[SHEET]!.cells.map((c) => `${c.rowId}:${c.columnId}`),
      ["r1:c1"],
    );

    // 6. Viewer (bob) write via POST /mcp is refused `role`
    const bobWrite = await mcp(
      http,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sheet.writeCell", arguments: { roomId: ROOM, sheetId: SHEET, rowId: "r1", columnId: "c1", value: "No" } },
      },
      { ...adminAuth, "x-amalgative-identity": "bob" },
    );
    const bobOut = parseMcpText(bobWrite) as { accepted: number; refused: { reason: string }[] };
    assert.equal(bobOut.accepted, 0);
    assert.equal(bobOut.refused[0]!.reason, "role");

    // 7. Editor (alice) write on live row r1 succeeds; write on deleted row r2 is refused `row-deleted`
    const aliceOk = await mcp(
      http,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "sheet.writeCell", arguments: { roomId: ROOM, sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Visible" } },
      },
      { ...adminAuth, "x-amalgative-identity": "alice" },
    );
    assert.equal((parseMcpText(aliceOk) as { accepted: number }).accepted, 1);

    const aliceDel = await mcp(
      http,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "sheet.writeCell", arguments: { roomId: ROOM, sheetId: SHEET, rowId: "r2", columnId: "c1", value: "Ghost" } },
      },
      { ...adminAuth, "x-amalgative-identity": "alice" },
    );
    const delOut = parseMcpText(aliceDel) as { accepted: number; refused: { reason: string }[] };
    assert.equal(delOut.accepted, 0);
    assert.equal(delOut.refused[0]!.reason, "row-deleted");
  });
});
