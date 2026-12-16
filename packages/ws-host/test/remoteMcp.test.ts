import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRemoteMcpRequest } from "../src/remoteMcp.ts";
import { DEFAULT_MANAGER_CONFIG, RoomManager } from "@amalgative/sync-core";
import { MemoryStore } from "@amalgative/storage";
import { ALL, makeGrant, some } from "@amalgative/protocol";
import type { Grant } from "@amalgative/protocol";

const SHEET = "sh1";

const EDITOR_GRANT: Grant = makeGrant({
  role: "editor",
  rows: ALL,
  columns: ALL,
  editableColumns: ALL,
  seesRoster: true,
});

const VIEWER_GRANT: Grant = makeGrant({
  role: "viewer",
  rows: some(["r1"]),
  columns: some(["c1"]),
  editableColumns: some([]),
  seesRoster: false,
});

function parseToolText(res: { body: Record<string, unknown> }): unknown {
  const result = res.body.result as { content: { type: string; text: string }[] };
  return JSON.parse(result.content[0]!.text);
}

test("remote MCP refuses unauthenticated requests, narrows snapshots by grant, and enforces write & row-deleted gates", async () => {
  const manager = new RoomManager(new MemoryStore(), { ...DEFAULT_MANAGER_CONFIG, now: () => 1000 });
  const room = await manager.get("project:p1");
  room.setDerivedColumns(SHEET, []);
  room.applySheetOps(
    "seed",
    [
      { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "a0", ts: 1, author: "alice" },
      { kind: "row", sheetId: SHEET, rowId: "r2", parentId: null, order: "a1", ts: 2, author: "alice" },
      { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Visible", ts: 3, author: "alice" },
      { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c2", value: "SecretCol", ts: 4, author: "alice" },
      { kind: "cell", sheetId: SHEET, rowId: "r2", columnId: "c1", value: "SecretRow", ts: 5, author: "alice" },
      { kind: "rowDelete", sheetId: SHEET, rowId: "r2", ts: 6, author: "alice" },
    ],
    EDITOR_GRANT,
    "alice",
  );

  // Unauthenticated
  const unauth = await handleRemoteMcpRequest({
    body: { jsonrpc: "2.0", id: 1, method: "initialize" },
    manager,
    resolveCaller: async () => null,
  });
  assert.equal(unauth.status, 401);

  // Viewer permissions + narrowed snapshot + write refusal
  const resolveViewer = async () => ({ identity: "bob", grant: VIEWER_GRANT });
  const permsRes = await handleRemoteMcpRequest({
    body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sheet.permissions", arguments: { roomId: "project:p1" } } },
    manager,
    resolveCaller: resolveViewer,
  });
  assert.equal(permsRes.status, 200);
  const perms = parseToolText(permsRes) as { role: string; rows: string; columns: string };
  assert.equal(perms.role, "viewer");
  assert.equal(perms.rows, "subset");
  assert.equal(perms.columns, "subset");

  const snapRes = await handleRemoteMcpRequest({
    body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sheet.readSnapshot", arguments: { roomId: "project:p1", sheetId: SHEET } } },
    manager,
    resolveCaller: resolveViewer,
  });
  const snap = parseToolText(snapRes) as Record<string, { cells: { rowId: string; columnId: string; value: unknown }[] }>;
  assert.deepEqual(
    snap[SHEET]!.cells.map((c) => `${c.rowId}:${c.columnId}`),
    ["r1:c1"],
  );

  const deniedWrite = await handleRemoteMcpRequest({
    body: {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "sheet.writeCell", arguments: { roomId: "project:p1", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Nope" } },
    },
    manager,
    resolveCaller: resolveViewer,
  });
  const deniedOut = parseToolText(deniedWrite) as { accepted: number; refused: { reason: string }[] };
  assert.equal(deniedOut.accepted, 0);
  assert.equal(deniedOut.refused[0]!.reason, "role");

  // Editor write succeeds on live row and refuses `row-deleted` on deleted row r2
  const resolveEditor = async () => ({ identity: "alice", grant: EDITOR_GRANT });
  const goodWrite = await handleRemoteMcpRequest({
    body: {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "sheet.writeCell", arguments: { roomId: "project:p1", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Updated" } },
    },
    manager,
    resolveCaller: resolveEditor,
  });
  assert.equal((parseToolText(goodWrite) as { accepted: number }).accepted, 1);

  const deletedWrite = await handleRemoteMcpRequest({
    body: {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "sheet.writeCell", arguments: { roomId: "project:p1", sheetId: SHEET, rowId: "r2", columnId: "c1", value: "Ghost" } },
    },
    manager,
    resolveCaller: resolveEditor,
  });
  const delOut = parseToolText(deletedWrite) as { accepted: number; refused: { reason: string }[] };
  assert.equal(delOut.accepted, 0);
  assert.equal(delOut.refused[0]!.reason, "row-deleted");
});
