/**
 * The `recurrence` sheet op — Sequence 0.6.5, wire 1.2.0 — at the protocol layer.
 *
 * The claims: the vendored op has Sequence's exact shape (strict, a record or null as the value,
 * a usable stamp); its entity key is Sequence's byte for byte; a `sheetOp` frame carrying a valid
 * one is a valid client frame; and a malformed pattern op, or a kind nobody defined, is still
 * refused — which is what `ws-host` turns into `bad_message`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entityKey,
  RecurrenceOpSchema,
  SheetOpSchema,
  SheetStateSchema,
  SHEET_SCHEMA_VERSION,
} from "../src/sheet.ts";
import { ClientMsgSchema, PROTOCOL_VERSION } from "../src/messages.ts";

const PATTERN = { every: "week", weekdays: [1], start: "2026-11-02", count: 3, occurrences: ["o1", "o2", "o3"] };

const recurrence = (over: Record<string, unknown> = {}) => ({
  kind: "recurrence",
  sheetId: "s1",
  rowId: "sum1",
  value: PATTERN,
  ts: 3,
  author: "A",
  ...over,
});

test("a well-formed recurrence op parses, and so does a STOP (value null)", () => {
  assert.equal(RecurrenceOpSchema.safeParse(recurrence()).success, true);
  assert.equal(RecurrenceOpSchema.safeParse(recurrence({ value: null })).success, true);
  assert.equal(RecurrenceOpSchema.safeParse(recurrence({ value: {} })).success, true, "an empty pattern is a record");
  // …and through the union the frame actually uses.
  assert.equal(SheetOpSchema.safeParse(recurrence()).success, true);
});

test("⚠ the pattern VALUE is passed through: any record, never parsed", () => {
  // Sequence's own RecurrenceSchema decides what a pattern is; a server that parsed it would
  // need a deploy every time a pattern gained a field.
  const odd = { every: "fortnight", somethingNew: { nested: [1, 2] } };
  const parsed = SheetOpSchema.parse(recurrence({ value: odd }));
  assert.deepEqual(parsed.kind === "recurrence" && parsed.value, odd, "the value was altered in transit");
});

test("⚠⚠ a MALFORMED recurrence op is refused — each way it can be wrong", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["no rowId", { rowId: undefined }],
    ["an empty rowId", { rowId: "" }],
    ["no sheetId", { sheetId: undefined }],
    ["an empty sheetId", { sheetId: "" }],
    ["a string value", { value: "weekly" }],
    ["an array value", { value: [] }],
    ["a number value", { value: 7 }],
    ["value missing", { value: undefined }],
    ["a negative ts", { ts: -1 }],
    ["a fractional ts", { ts: 1.5 }],
    ["an empty author", { author: "" }],
    ["an unknown field (strict, like Sequence's)", { resourceId: "res_alice" }],
  ];
  for (const [why, over] of bad) {
    const op = recurrence(over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete (op as Record<string, unknown>)[k];
    assert.equal(SheetOpSchema.safeParse(op).success, false, `accepted a recurrence op with ${why}`);
  }
});

test("⚠ the entity key is Sequence's, byte for byte — one recurring task, one entity per sheet", () => {
  assert.deepEqual(entityKey(RecurrenceOpSchema.parse(recurrence())), { scope: "s1", id: "recurrence:sum1" });
  assert.notDeepEqual(
    entityKey(RecurrenceOpSchema.parse(recurrence({ rowId: "sum2" }))),
    entityKey(RecurrenceOpSchema.parse(recurrence())),
  );
  assert.equal(entityKey(RecurrenceOpSchema.parse(recurrence({ sheetId: "s2" }))).scope, "s2");
  // ⚠ Not the summary ROW's key: the pattern and the row it describes are separate entities.
  const summaryRow = { kind: "row" as const, sheetId: "s1", rowId: "sum1", parentId: null, order: "m", ts: 1, author: "A" };
  assert.notEqual(entityKey(SheetOpSchema.parse(summaryRow)).id, entityKey(RecurrenceOpSchema.parse(recurrence())).id);
});

test("a sheetOp FRAME holding a recurrence is a valid client message", () => {
  assert.equal(ClientMsgSchema.safeParse({ t: "sheetOp", ops: [recurrence()] }).success, true);
});

test("⚠⚠ the control: a near-miss kind is still refused, and one bad op refuses the whole frame", () => {
  assert.equal(ClientMsgSchema.safeParse({ t: "sheetOp", ops: [recurrence({ kind: "recurring" })] }).success, false);
  const mixed = {
    t: "sheetOp",
    ops: [{ kind: "row", sheetId: "s1", rowId: "o1", order: "m", ts: 1, author: "A" }, recurrence({ value: "nope" })],
  };
  assert.equal(ClientMsgSchema.safeParse(mixed).success, false);
});

test("⚠ the version: the SHEET stamp is past 1.2.0 within major 1, the handshake did not move", () => {
  // 1.2.0 is a minor — a kind added, no meaning changed. PROTOCOL_VERSION is an exact-equality
  // gate at hello, and moving it would refuse every client in the field. (1.3.0, the column kind,
  // is pinned exactly in `column.test.ts`.)
  const [major, minor] = SHEET_SCHEMA_VERSION.split(".").map(Number);
  assert.equal(major, 1);
  assert.ok(minor! >= 2, `SHEET_SCHEMA_VERSION ${SHEET_SCHEMA_VERSION} predates the recurrence kind`);
  assert.equal(PROTOCOL_VERSION, 1);
});

test("a sheet state persisted BEFORE 1.2.0 (no recurrences key) still parses; one with recurrences does too", () => {
  assert.equal(SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [] }).success, true);
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], recurrences: [recurrence()] }).success,
    true,
  );
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], recurrences: [recurrence({ value: 1 })] })
      .success,
    false,
    "a malformed persisted recurrence was accepted",
  );
});
