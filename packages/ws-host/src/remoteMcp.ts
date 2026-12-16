/**
 * Permission-checked remote MCP HTTP handler (`POST /mcp`, §15.5).
 *
 * Exposes `initialize`, `tools/list`, and `tools/call` for `sheet.permissions`,
 * `sheet.readSnapshot`, and `sheet.writeCell` strictly behind caller grant
 * resolution and the same `Room` admission/write gates (`mayWrite`, `derived-column`,
 * `column-deleted`, `row-deleted`) enforced on WebSocket clients.
 */

import { ALL, DENY_ALL, type Grant, type SheetOp } from "@amalgative/protocol";
import type { RoomManager } from "@amalgative/sync-core";

export interface McpCaller {
  readonly identity: string;
  readonly grant: Grant;
}

export type ResolveMcpCaller = (roomId: string) => Promise<McpCaller | null>;

export interface RemoteMcpResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "sheet.permissions",
    description: "Inspect the caller's resolved role and scope summary for a room.",
    inputSchema: {
      type: "object",
      properties: { roomId: { type: "string" } },
      required: ["roomId"],
    },
  },
  {
    name: "sheet.readSnapshot",
    description: "Read a permission-narrowed sheet snapshot from a collaboration room.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        sheetId: { type: "string" },
      },
      required: ["roomId"],
    },
  },
  {
    name: "sheet.writeCell",
    description: "Write a cell value through the room's permission and tombstone gates.",
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string" },
        sheetId: { type: "string" },
        rowId: { type: "string" },
        columnId: { type: "string" },
        value: {},
      },
      required: ["roomId", "sheetId", "rowId", "columnId", "value"],
    },
  },
] as const;

function rpcOk(id: unknown, result: unknown): RemoteMcpResult {
  return { status: 200, body: { jsonrpc: "2.0", id: id ?? null, result } };
}

function rpcErr(status: number, id: unknown, code: number, message: string): RemoteMcpResult {
  return { status, body: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } };
}

export async function handleRemoteMcpRequest(input: {
  body: unknown;
  manager: RoomManager;
  resolveCaller: ResolveMcpCaller;
}): Promise<RemoteMcpResult> {
  const { body, manager, resolveCaller } = input;
  if (typeof body !== "object" || body === null) {
    return rpcErr(400, null, -32600, "Invalid JSON-RPC request body.");
  }
  const req = body as { id?: unknown; method?: unknown; params?: unknown };
  const id = req.id ?? null;
  if (typeof req.method !== "string") {
    return rpcErr(400, id, -32600, "Missing JSON-RPC method.");
  }

  if (req.method === "initialize") {
    const auth = await resolveCaller("");
    if (!auth) return rpcErr(401, id, -32001, "Unauthorized");
    return rpcOk(id, {
      protocolVersion: "2025-03-26",
      serverInfo: { name: "amalgative-remote-mcp", version: "0.2.4" },
      capabilities: { tools: {} },
    });
  }

  if (req.method === "tools/list") {
    const auth = await resolveCaller("");
    if (!auth) return rpcErr(401, id, -32001, "Unauthorized");
    return rpcOk(id, { tools: MCP_TOOLS });
  }

  if (req.method !== "tools/call") {
    return rpcErr(404, id, -32601, `Unknown method: ${req.method}`);
  }

  const params = (typeof req.params === "object" && req.params !== null ? req.params : {}) as {
    name?: unknown;
    arguments?: unknown;
  };
  const toolName = typeof params.name === "string" ? params.name : "";
  const args = (typeof params.arguments === "object" && params.arguments !== null
    ? params.arguments
    : {}) as Record<string, unknown>;
  const roomId = typeof args.roomId === "string" ? args.roomId.trim() : "";

  if (!roomId) {
    return rpcErr(400, id, -32602, "Tool arguments must include a non-empty roomId.");
  }

  const caller = await resolveCaller(roomId);
  if (!caller) {
    return rpcErr(401, id, -32001, "Unauthorized");
  }
  const grant = caller.grant ?? DENY_ALL;

  if (toolName === "sheet.permissions") {
    return rpcOk(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            identity: caller.identity,
            role: grant.role,
            rows: grant.rows === ALL ? "all" : "subset",
            columns: grant.columns === ALL ? "all" : "subset",
            editableColumns: grant.editableColumns === ALL ? "all" : "subset",
            seesRoster: grant.seesRoster,
          }),
        },
      ],
    });
  }

  if (toolName === "sheet.readSnapshot") {
    const room = await manager.get(roomId);
    const snap = room.sheetSnapshot(grant);
    const sheetId = typeof args.sheetId === "string" ? args.sheetId.trim() : "";
    const filtered = sheetId ? { [sheetId]: snap[sheetId] ?? { rows: [], cells: [], derivedColumnIds: [] } } : snap;
    return rpcOk(id, {
      content: [{ type: "text", text: JSON.stringify(filtered) }],
    });
  }

  if (toolName === "sheet.writeCell") {
    const sheetId = typeof args.sheetId === "string" ? args.sheetId.trim() : "";
    const rowId = typeof args.rowId === "string" ? args.rowId.trim() : "";
    const columnId = typeof args.columnId === "string" ? args.columnId.trim() : "";
    if (!sheetId || !rowId || !columnId || !("value" in args)) {
      return rpcErr(400, id, -32602, "sheet.writeCell requires roomId, sheetId, rowId, columnId, and value.");
    }
    const room = await manager.get(roomId);
    const op: SheetOp = {
      kind: "cell",
      sheetId,
      rowId,
      columnId,
      value: args.value as string | number | boolean | null,
      ts: Date.now(),
      author: caller.identity,
    };
    const outcome = room.applySheetOps(`mcp:${caller.identity}`, [op], grant, caller.identity);
    return rpcOk(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            accepted: outcome.accepted.length,
            refused: outcome.refused.map((r) => ({
              rowId: r.op.kind === "cell" ? r.op.rowId : null,
              columnId: r.op.kind === "cell" ? r.op.columnId : null,
              reason: r.reason.ok ? null : r.reason.reason,
            })),
          }),
        },
      ],
    });
  }

  return rpcErr(404, id, -32601, `Unknown tool: ${toolName}`);
}
