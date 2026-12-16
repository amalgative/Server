/**
 * The `column` sheet op — Sequence 0.6.5's live column sync, wire 1.3.0 — at the protocol layer.
 *
 * The claims: the vendored op has Sequence's exact shape (strict, a record or null as the value,
 * `after` a column id / null / absent, a usable stamp); its entity key is Sequence's byte for byte
 * and collides with no row or cell key; a `sheetOp` frame carrying a valid one is a valid client
 * frame; and a malformed column op, or a near-miss kind, is still refused — which is what `ws-host`
 * turns into `bad_message`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entityKey,
  ColumnOpSchema,
  SheetOpSchema,
  SheetStateSchema,
  SHEET_SCHEMA_VERSION,
} from "../src/sheet.ts";
import { ClientMsgSchema, PROTOCOL_VERSION } from "../src/messages.ts";

const BUDGET = { name: "Budget", type: "currency", options: { currency: "USD" }, formula: "=[Cost]@row * 1.1" };

const column = (over: Record<string, unknown> = {}) => ({
  kind: "column",
  sheetId: "s1",
  columnId: "col_budget",
  value: BUDGET,
  after: "col_name",
  ts: 3,
  author: "A",
  ...over,
});

test("a well-formed column op parses — an add, a DELETE (value null), first (after null), and no position", () => {
  assert.equal(ColumnOpSchema.safeParse(column()).success, true);
  assert.equal(ColumnOpSchema.safeParse(column({ value: null })).success, true, "a delete was refused");
  assert.equal(ColumnOpSchema.safeParse(column({ after: null })).success, true, "`after: null` (first) was refused");
  const noPosition = column();
  delete (noPosition as Record<string, unknown>).after;
  assert.equal(ColumnOpSchema.safeParse(noPosition).success, true, "an absent `after` (no position) was refused");
  assert.equal(ColumnOpSchema.safeParse(column({ value: {} })).success, true, "an empty definition is a record");
  // …and through the union the frame actually uses.
  assert.equal(SheetOpSchema.safeParse(column()).success, true);
});

test("⚠ the definition VALUE is passed through: any record, never parsed or trimmed", () => {
  // Sequence's own ColumnSchema decides what a column is; a server that parsed it would need a
  // deploy every time a column type gained an option.
  const odd = { name: "X", type: "somethingNew", options: { nested: [1, 2] }, formula: "=1" };
  const parsed = SheetOpSchema.parse(column({ value: odd }));
  assert.deepEqual(parsed.kind === "column" && parsed.value, odd, "the value was altered in transit");
  // `after` survives as sent, in all three forms.
  assert.equal((SheetOpSchema.parse(column()) as { after?: unknown }).after, "col_name");
  assert.equal((SheetOpSchema.parse(column({ after: null })) as { after?: unknown }).after, null);
  const noPosition = column();
  delete (noPosition as Record<string, unknown>).after;
  assert.equal("after" in SheetOpSchema.parse(noPosition), false, "an absent `after` came back present");
});

test("⚠⚠ a MALFORMED column op is refused — each way it can be wrong", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["no columnId", { columnId: undefined }],
    ["an empty columnId", { columnId: "" }],
    ["no sheetId", { sheetId: undefined }],
    ["an empty sheetId", { sheetId: "" }],
    ["a string value", { value: "Budget" }],
    ["an array value", { value: [] }],
    ["a number value", { value: 7 }],
    ["value missing", { value: undefined }],
    ["an empty-string after", { after: "" }],
    ["a numeric after", { after: 2 }],
    ["a negative ts", { ts: -1 }],
    ["a fractional ts", { ts: 1.5 }],
    ["an empty author", { author: "" }],
    ["an unknown field (strict, like Sequence's)", { rowId: "r1" }],
  ];
  for (const [why, over] of bad) {
    const op = column(over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete (op as Record<string, unknown>)[k];
    assert.equal(SheetOpSchema.safeParse(op).success, false, `accepted a column op with ${why}`);
  }
});

test("⚠ the entity key is Sequence's, byte for byte — one column, one entity per sheet", () => {
  assert.deepEqual(entityKey(ColumnOpSchema.parse(column())), { scope: "s1", id: "column:col_budget" });
  assert.notDeepEqual(
    entityKey(ColumnOpSchema.parse(column({ columnId: "col_other" }))),
    entityKey(ColumnOpSchema.parse(column())),
  );
  assert.equal(entityKey(ColumnOpSchema.parse(column({ sheetId: "s2" }))).scope, "s2");
  // ⚠ A delete is the SAME entity as the add it beats — that is what keeps it deleted.
  assert.deepEqual(entityKey(ColumnOpSchema.parse(column({ value: null }))), entityKey(ColumnOpSchema.parse(column())));
  // ⚠ The key CAN be spelled by a row id, or by a cell on row `column` — which is why the room
  // keeps columns in a collection of their own.
  const spoofRow = { kind: "row" as const, sheetId: "s1", rowId: "column:col_budget", parentId: null, order: "m", ts: 1, author: "A" };
  const spoofCell = { kind: "cell" as const, sheetId: "s1", rowId: "column", columnId: "col_budget", value: "x", ts: 1, author: "A" };
  assert.equal(entityKey(SheetOpSchema.parse(spoofRow)).id, "column:col_budget");
  assert.equal(entityKey(SheetOpSchema.parse(spoofCell)).id, "column:col_budget");
});

test("a sheetOp FRAME holding column ops is a valid client message", () => {
  assert.equal(
    ClientMsgSchema.safeParse({ t: "sheetOp", ops: [column(), column({ columnId: "col_b", value: null })] }).success,
    true,
  );
});

test("⚠⚠ the control: a near-miss kind is still refused, and one bad op refuses the whole frame", () => {
  assert.equal(ClientMsgSchema.safeParse({ t: "sheetOp", ops: [column({ kind: "columns" })] }).success, false);
  const mixed = {
    t: "sheetOp",
    ops: [{ kind: "row", sheetId: "s1", rowId: "r1", order: "m", ts: 1, author: "A" }, column({ value: "nope" })],
  };
  assert.equal(ClientMsgSchema.safeParse(mixed).success, false);
});

test("⚠ the version: the SHEET stamp is past 1.3.0 within major 1, the handshake did not move", () => {
  // 1.3.0 is a minor — a kind added, no meaning changed. PROTOCOL_VERSION is an exact-equality
  // gate at hello, and moving it would refuse every client in the field. (1.4.0, the scenario kind,
  // is pinned exactly in `scenario.test.ts`.)
  const [major, minor] = SHEET_SCHEMA_VERSION.split(".").map(Number);
  assert.equal(major, 1);
  assert.ok(minor! >= 3, `SHEET_SCHEMA_VERSION ${SHEET_SCHEMA_VERSION} predates the column kind`);
  assert.equal(PROTOCOL_VERSION, 1);
});

test("a sheet state persisted BEFORE 1.3.0 (no columns key) still parses; one with columns, deletes included, does too", () => {
  assert.equal(SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [] }).success, true);
  assert.equal(
    SheetStateSchema.safeParse({
      rows: [],
      cells: [],
      derivedColumnIds: [],
      columns: [column(), column({ columnId: "col_gone", value: null })],
    }).success,
    true,
  );
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], columns: [column({ value: 1 })] }).success,
    false,
    "a malformed persisted column was accepted",
  );
});
