/**
 * The `resourceCalendar` sheet op — Sequence 0.6.5, wire 1.1.0 — at the protocol layer.
 *
 * The claims: the vendored op has Sequence's exact shape (strict, a record or null as the value,
 * a usable stamp); its entity key is Sequence's byte for byte; a `sheetOp` frame carrying a valid
 * one is a valid client frame; and a frame naming a kind nobody defined, or a malformed calendar,
 * is still refused — which is what `ws-host` turns into `bad_message`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entityKey,
  ResourceCalendarOpSchema,
  SheetOpSchema,
  SheetStateSchema,
  SHEET_SCHEMA_VERSION,
} from "../src/sheet.ts";
import { ClientMsgSchema, PROTOCOL_VERSION } from "../src/messages.ts";

const calendar = (over: Record<string, unknown> = {}) => ({
  kind: "resourceCalendar",
  sheetId: "s1",
  resourceId: "res_alice",
  value: { exceptions: [{ date: "2026-01-07", working: false }] },
  ts: 3,
  author: "A",
  ...over,
});

test("a well-formed calendar op parses, and so does a REMOVAL (value null)", () => {
  assert.equal(ResourceCalendarOpSchema.safeParse(calendar()).success, true);
  assert.equal(ResourceCalendarOpSchema.safeParse(calendar({ value: null })).success, true);
  assert.equal(ResourceCalendarOpSchema.safeParse(calendar({ value: {} })).success, true, "an empty calendar is a record");
  // …and through the union the frame actually uses.
  assert.equal(SheetOpSchema.safeParse(calendar()).success, true);
});

test("⚠ the calendar VALUE is passed through: any record, never parsed", () => {
  // Sequence's own ResourceCalendarSchema decides what a calendar is; a server that parsed it
  // would need a deploy every time a calendar gained a field.
  const odd = { week: [1, 2, 3], hours: { mon: 8 }, somethingNew: "a later build's field" };
  const parsed = SheetOpSchema.parse(calendar({ value: odd }));
  assert.deepEqual(parsed.kind === "resourceCalendar" && parsed.value, odd, "the value was altered in transit");
});

test("⚠⚠ a MALFORMED calendar op is refused — each way it can be wrong", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["no resourceId", { resourceId: undefined }],
    ["an empty resourceId", { resourceId: "" }],
    ["no sheetId", { sheetId: undefined }],
    ["an empty sheetId", { sheetId: "" }],
    ["a string value", { value: "Mon-Fri" }],
    ["an array value", { value: [] }],
    ["a number value", { value: 8 }],
    ["value missing", { value: undefined }],
    ["a negative ts", { ts: -1 }],
    ["a fractional ts", { ts: 1.5 }],
    ["an empty author", { author: "" }],
    ["an unknown field (strict, like Sequence's)", { rowId: "r1" }],
  ];
  for (const [why, over] of bad) {
    const op = calendar(over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete (op as Record<string, unknown>)[k];
    assert.equal(SheetOpSchema.safeParse(op).success, false, `accepted a calendar op with ${why}`);
  }
});

test("⚠ the entity key is Sequence's, byte for byte — one person, one entity per sheet", () => {
  assert.deepEqual(entityKey(ResourceCalendarOpSchema.parse(calendar())), { scope: "s1", id: "resourceCalendar:res_alice" });
  // A different person is a different entity; the same person on another sheet is another scope.
  assert.notDeepEqual(
    entityKey(ResourceCalendarOpSchema.parse(calendar({ resourceId: "res_bob" }))),
    entityKey(ResourceCalendarOpSchema.parse(calendar())),
  );
  assert.equal(entityKey(ResourceCalendarOpSchema.parse(calendar({ sheetId: "s2" }))).scope, "s2");
});

test("a sheetOp FRAME holding a calendar is a valid client message", () => {
  const frame = { t: "sheetOp", ops: [calendar()] };
  assert.equal(ClientMsgSchema.safeParse(frame).success, true);
});

test("⚠⚠ the control: a sheetOp frame naming a kind nobody defined is still refused", () => {
  // Learning one kind must not have loosened the union into accepting any kind.
  const frame = { t: "sheetOp", ops: [{ ...calendar(), kind: "resourceHoliday" }] };
  assert.equal(ClientMsgSchema.safeParse(frame).success, false);
  // …and one bad op refuses the whole frame, which is WHY Sequence sends calendars alone.
  const mixed = {
    t: "sheetOp",
    ops: [{ kind: "row", sheetId: "s1", rowId: "r1", order: "m", ts: 1, author: "A" }, calendar({ value: "nope" })],
  };
  assert.equal(ClientMsgSchema.safeParse(mixed).success, false);
});

test("⚠ the version: the SHEET stamp is past 1.1.0 within major 1, the handshake did not move", () => {
  // 1.1.0 is a minor — a kind added, no meaning changed. PROTOCOL_VERSION is an exact-equality
  // gate at hello, and moving it would refuse every client in the field. (1.2.0, the recurrence
  // kind, is pinned exactly in `recurrence.test.ts`.)
  const [major, minor] = SHEET_SCHEMA_VERSION.split(".").map(Number);
  assert.equal(major, 1);
  assert.ok(minor! >= 1, `SHEET_SCHEMA_VERSION ${SHEET_SCHEMA_VERSION} predates the calendar kind`);
  assert.equal(PROTOCOL_VERSION, 1);
});

test("a sheet state persisted BEFORE 1.1.0 (no calendars key) still parses; one with calendars does too", () => {
  assert.equal(SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [] }).success, true);
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], calendars: [calendar()] }).success,
    true,
  );
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], calendars: [calendar({ value: 1 })] })
      .success,
    false,
    "a malformed persisted calendar was accepted",
  );
});
