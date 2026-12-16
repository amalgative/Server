/**
 * The `recurrence` op in a sheet room — Sequence 0.6.5, wire 1.2.0.
 *
 * The claims, each with the control that keeps it honest:
 *  - a member's pattern op is stored, fanned out and served to a joiner; the LATER write wins
 *    per (sheet, summary row), including a stop (`value: null`);
 *  - it is persisted and comes back on hydration with its STAMPS, so a stale write still loses;
 *  - it travels in a frame of its OWN, after the occurrence rows and cells sent beside it;
 *  - it follows its summary row into the welcome: a deleted task's pattern is not served, and
 *    comes back with the row;
 *  - only a reader who sees every row and every column is sent one or may write one
 *    (`mayKnowRecurrences`) — a dynamic-view recipient is refused even when the summary row is in
 *    their view, because the pattern names and dates occurrence rows that may not be.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG, sheetOpFrames } from "../src/room.ts";
import { ALL, DENY_ALL, makeGrant, some } from "@amalgative/protocol";
import type {
  CellOp,
  Grant,
  RecurrenceOp,
  ResourceCalendarOp,
  RowDeleteOp,
  RowOp,
  ServerMsg,
  SheetOp,
} from "@amalgative/protocol";

const SHEET = "sh1";

function room(): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  r.setDerivedColumns(SHEET, []);
  return r;
}

function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}
const presence = { name: "n", color: "#fff" };
const sheetFrames = (c: ReturnType<typeof conn>) =>
  c.sent.filter((m) => m.t === "sheetOp") as Extract<ServerMsg, { t: "sheetOp" }>[];

const WEEKLY = { every: "week", weekdays: [1], start: "2026-11-02", count: 3, occurrences: ["o1", "o2", "o3"] };
const FORTNIGHTLY = { every: "week", interval: 2, weekdays: [1], start: "2026-11-02", count: 2, occurrences: ["o1", "o2"] };

const rec = (rowId: string, value: Record<string, unknown> | null, ts: number, author = "A"): RecurrenceOp => ({
  kind: "recurrence",
  sheetId: SHEET,
  rowId,
  value,
  ts,
  author,
});
const row = (rowId: string, ts = 1, parentId: string | null = null): RowOp => ({
  kind: "row",
  sheetId: SHEET,
  rowId,
  parentId,
  order: "a0",
  ts,
  author: "A",
});
const rowDelete = (rowId: string, ts: number): RowDeleteOp => ({ kind: "rowDelete", sheetId: SHEET, rowId, ts, author: "A" });
const cell = (rowId: string, columnId: string, value: string, ts = 1): CellOp => ({
  kind: "cell",
  sheetId: SHEET,
  rowId,
  columnId,
  value,
  ts,
  author: "A",
});
const cal = (resourceId: string, ts: number): ResourceCalendarOp => ({
  kind: "resourceCalendar",
  sheetId: SHEET,
  resourceId,
  value: null,
  ts,
  author: "A",
});

/** A recurring task as Sequence commits it: the summary and its occurrences, then the pattern. */
const series = (ts = 1): SheetOp[] => [
  row("sum1", ts),
  row("o1", ts, "sum1"),
  row("o2", ts, "sum1"),
  row("o3", ts, "sum1"),
  cell("o1", "start", "2026-11-02", ts + 1),
  rec("sum1", WEEKLY, ts + 2),
];

/** A member of the sheet — what `permissionModel.ts` issues to membership. */
const MEMBER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });
/** A member whose role is read-only. */
const VIEWER: Grant = makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true });
/** A dynamic-view recipient who sees the SUMMARY and one occurrence, every column, as an editor. */
const VIEW_SUMMARY: Grant = makeGrant({ role: "editor", rows: some(["sum1", "o1"]), columns: ALL, editableColumns: ALL });
/** …and one whose view holds every row of the series, but as a list — still a narrowed grant. */
const VIEW_WHOLE_SERIES: Grant = makeGrant({
  role: "editor",
  rows: some(["sum1", "o1", "o2", "o3"]),
  columns: ALL,
  editableColumns: ALL,
});
/** A recipient who cannot see the summary row at all. */
const VIEW_OTHER: Grant = makeGrant({ role: "editor", rows: some(["r9"]), columns: ALL, editableColumns: ALL });
/** Every row, but not every column — the pattern restates Start and Duration. */
const ALL_ROWS_SOME_COLUMNS: Grant = makeGrant({
  role: "editor",
  rows: ALL,
  columns: some(["name"]),
  editableColumns: ["name"],
  seesRoster: true,
});
/** Every row and column, shown nobody. A pattern is about rows, not people: the roster is not asked. */
const ALL_NO_ROSTER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL });

/** The patterns one reader is served, keyed by summary row. */
function patternsFor(r: Room, grant: Grant): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const op of r.sheetSnapshot(grant)[SHEET]?.recurrences ?? []) out[op.rowId] = op.value;
  return out;
}

// ---------------------------------------------------------------------------
// Store and relay — the control that it works at all
// ---------------------------------------------------------------------------

test("a member's recurrence op is accepted, fanned out to a peer member, and served to a joiner", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.setSheetGrant("A", MEMBER);
  r.setSheetGrant("B", MEMBER);
  r.join(a, presence);
  r.join(b, presence);

  const res = r.applySheetOps("A", series(), MEMBER);
  assert.equal(res.accepted.length, 6);
  assert.equal(res.refused.length, 0);

  const got = sheetFrames(b).flatMap((f) => f.ops).filter((o) => o.kind === "recurrence");
  assert.deepEqual(got, [rec("sum1", WEEKLY, 3)], "the peer was not sent the pattern");
  assert.equal(sheetFrames(a).length, 0, "the author was echoed to");
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY }, "a joiner is not served the pattern");
});

test("⚠ later write wins per task: an OLDER op is not applied, relayed, or served", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [row("sum1", 1), row("sum2", 1), rec("sum1", FORTNIGHTLY, 10)], MEMBER);
  const framesBefore = sheetFrames(b).length;
  const stale = r.applySheetOps("A", [rec("sum1", WEEKLY, 4, "Z")], MEMBER);
  assert.equal(stale.accepted.length, 0, "an older pattern beat a newer one");
  assert.equal(sheetFrames(b).length, framesBefore, "the losing write was relayed");
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: FORTNIGHTLY });
  // …and the pattern is ONE value: the newer write replaces it whole, nothing merges.
  r.applySheetOps("A", [rec("sum1", WEEKLY, 11)], MEMBER);
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY });
  assert.equal("interval" in (patternsFor(r, MEMBER).sum1 as object), false, "an older field survived the newer write");
  // Another task is another entity — untouched.
  r.applySheetOps("A", [rec("sum2", FORTNIGHTLY, 2)], MEMBER);
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY, sum2: FORTNIGHTLY });
});

test("⚠ a STOP (value null) wins like any write, and is kept so a joiner learns it", () => {
  const r = room();
  r.applySheetOps("A", [row("sum1", 1), rec("sum1", WEEKLY, 5)], MEMBER);
  assert.equal(r.applySheetOps("A", [rec("sum1", null, 6)], MEMBER).accepted.length, 1);
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: null }, "the stop was not served");
  // An older set arriving late must not bring it back — the reason it is not a sweepable tombstone.
  assert.equal(r.applySheetOps("A", [rec("sum1", FORTNIGHTLY, 3)], MEMBER).accepted.length, 0);
  r.sweep();
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: null });
});

test("⚠ the pattern, its summary ROW and a cell spelling the same key are three entities", () => {
  const r = room();
  // A row whose id IS `recurrence:sum1`, and a cell whose `<rowId>:<columnId>` spells it too.
  r.applySheetOps(
    "A",
    [row("sum1", 1), row("recurrence:sum1", 9), row("recurrence", 9), cell("recurrence", "sum1", "x", 9), rec("sum1", WEEKLY, 2)],
    MEMBER,
  );
  const state = r.sheetSnapshot(MEMBER)[SHEET]!;
  assert.deepEqual(state.rows.map((o) => o.rowId).sort(), ["recurrence", "recurrence:sum1", "sum1"]);
  assert.equal(state.cells.length, 1);
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY }, "the older pattern lost to a row or a cell");
});

test("a recurrence is not §13.4 history — its occurrence rows and cells are recorded as themselves", () => {
  const r = room();
  r.applySheetOps("A", series(), MEMBER);
  const kinds = r.sheetHistoryFor(MEMBER).map((e) => e.kind);
  assert.deepEqual(kinds, ["row", "row", "row", "row", "cell"]);
});

test("a sheet with no recurrences serves and persists exactly what it did before wire 1.2.0", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cell("r1", "c1", "x", 2)], MEMBER);
  assert.equal("recurrences" in r.sheetSnapshot(MEMBER)[SHEET]!, false);
  assert.equal("recurrences" in r.persistedSnapshot().sheet![SHEET]!, false);
});

// ---------------------------------------------------------------------------
// The welcome follows the summary row
// ---------------------------------------------------------------------------

test("⚠ a deleted task's pattern is not served — and comes back when the row does", () => {
  const r = room();
  r.applySheetOps("A", series(), MEMBER);
  r.applySheetOps("A", [rowDelete("sum1", 20)], MEMBER);
  assert.deepEqual(patternsFor(r, MEMBER), {}, "a pattern was served for a row the joiner is not sent");
  // Kept underneath, like the deleted row's cells — persisted, so a restart keeps it too.
  const saved = r.persistedSnapshot().sheet![SHEET]!;
  assert.deepEqual(saved.recurrences?.map((o) => o.rowId), ["sum1"]);
  // §13.4's restore: the row is put back, and its pattern is served with it.
  r.applySheetOps("A", [row("sum1", 21)], MEMBER);
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY });
});

test("a sheet holding ONLY a pattern (no rows) serves no sheet at all — there is no row to sit on", () => {
  const r = room();
  r.applySheetOps("A", [rec("sum1", WEEKLY, 2)], MEMBER);
  assert.equal(r.sheetSnapshot(MEMBER)[SHEET], undefined);
  assert.deepEqual(r.persistedSnapshot().sheet![SHEET]!.recurrences?.map((o) => o.rowId), ["sum1"], "…but it is kept");
});

// ---------------------------------------------------------------------------
// Frames — the compatibility rule
// ---------------------------------------------------------------------------

test("⚠⚠ a pattern mixed into a batch is fanned out in a frame of its OWN, after the rows and cells", () => {
  // A Sequence build before 1.2.0 drops a whole frame naming an unknown kind. Mixed, one task's
  // pattern would cost that client every occurrence beside it.
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [row("sum1", 1), rec("sum1", WEEKLY, 2), row("o1", 3, "sum1"), cell("o1", "c1", "x", 4)], MEMBER);
  const kinds = sheetFrames(b).map((f) => f.ops.map((o) => o.kind));
  assert.deepEqual(kinds, [["row", "row", "cell"], ["recurrence"]]);
});

test("sheetOpFrames: calendars and patterns each alone, in the order they came; nothing else moves", () => {
  const plain: SheetOp[] = [row("r1"), cell("r1", "c1", "x")];
  assert.deepEqual(sheetOpFrames(plain), [plain]);
  assert.deepEqual(sheetOpFrames([]), []);
  assert.deepEqual(sheetOpFrames([rec("sum1", null, 1)]), [[rec("sum1", null, 1)]]);
  const mixed: SheetOp[] = [rec("sum1", WEEKLY, 1), row("r1"), cal("res_a", 2), cell("r1", "c1", "x"), rec("sum2", null, 3)];
  assert.deepEqual(sheetOpFrames(mixed), [
    [row("r1"), cell("r1", "c1", "x")],
    [rec("sum1", WEEKLY, 1)],
    [cal("res_a", 2)],
    [rec("sum2", null, 3)],
  ]);
});

// ---------------------------------------------------------------------------
// Who may know and write a pattern
// ---------------------------------------------------------------------------

test("⚠⚠ a read-only member may not write a pattern — refused as `role`, and nothing lands", () => {
  const r = room();
  r.applySheetOps("A", [row("sum1", 1)], MEMBER);
  const res = r.applySheetOps("V", [rec("sum1", WEEKLY, 5)], VIEWER);
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
  assert.deepEqual(patternsFor(r, MEMBER), {});
  // …but may READ one: a viewer member sees every row and column.
  r.applySheetOps("A", [rec("sum1", WEEKLY, 6)], MEMBER);
  assert.deepEqual(patternsFor(r, VIEWER), { sum1: WEEKLY });
});

test("⚠⚠ a narrowed grant may not write a pattern EVEN AS AN EDITOR OF THE SUMMARY, and the reason names no row", () => {
  const r = room();
  r.applySheetOps("A", [row("sum1", 1), row("o1", 1, "sum1"), row("r9", 1)], MEMBER);
  for (const g of [VIEW_SUMMARY, VIEW_WHOLE_SERIES, VIEW_OTHER, ALL_ROWS_SOME_COLUMNS, DENY_ALL]) {
    const res = r.applySheetOps("S", [rec("sum1", WEEKLY, 5)], g);
    // ⚠ `role` for the summary in view (VIEW_SUMMARY) and out of it (VIEW_OTHER) alike.
    assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
  }
  assert.deepEqual(patternsFor(r, MEMBER), {}, "a narrowed grant wrote a pattern");
  // The control: the same recipient's ordinary writes on their own rows still land.
  assert.equal(r.applySheetOps("S", [cell("sum1", "c1", "ok", 2)], VIEW_SUMMARY).accepted.length, 1);
  assert.equal(r.applySheetOps("S", [row("o1", 3, "sum1")], VIEW_SUMMARY).accepted.length, 1);
});

test("⚠ the roster is NOT asked: every row and column, shown nobody, may read and write a pattern", () => {
  // The difference from calendars, on purpose: a pattern is about rows, not people.
  const r = room();
  r.applySheetOps("A", [row("sum1", 1)], MEMBER);
  assert.equal(r.applySheetOps("S", [rec("sum1", WEEKLY, 2)], ALL_NO_ROSTER).accepted.length, 1);
  assert.deepEqual(patternsFor(r, ALL_NO_ROSTER), { sum1: WEEKLY });
});

test("⚠⚠ a narrowed reader is never SENT a pattern — not live, not in a snapshot, not on reconnect — but still gets their rows", () => {
  const r = room();
  const sub = conn("SUB");
  const other = conn("OTHER");
  const cols = conn("COLS");
  const mate = conn("MATE");
  r.setSheetGrant("SUB", VIEW_SUMMARY);
  r.setSheetGrant("OTHER", VIEW_OTHER);
  r.setSheetGrant("COLS", ALL_ROWS_SOME_COLUMNS);
  r.setSheetGrant("MATE", MEMBER);
  for (const c of [sub, other, cols, mate]) r.join(c, presence);
  r.applySheetOps("A", series(), MEMBER);

  // The summary-row holder: their two rows and their cell arrive; the pattern does not.
  const subOps = sheetFrames(sub).flatMap((f) => f.ops);
  assert.deepEqual(subOps.map((o) => o.kind), ["row", "row", "cell"], "the narrowed reader was sent a pattern live");
  assert.deepEqual(
    subOps.filter((o) => o.kind === "row").map((o) => (o as RowOp).rowId),
    ["sum1", "o1"],
    "the control: the rows in their view did arrive",
  );
  assert.deepEqual(patternsFor(r, VIEW_SUMMARY), {}, "…or in their snapshot");
  assert.deepEqual(
    r.sheetOpsSince(0, VIEW_SUMMARY).map((o) => o.kind),
    ["row", "row", "cell"],
    "…or in their reconnect delta",
  );
  // The reader who cannot see the summary at all hears nothing; the column-narrowed one no pattern.
  assert.equal(sheetFrames(other).length, 0);
  assert.ok(sheetFrames(cols).flatMap((f) => f.ops).every((o) => o.kind !== "recurrence"));
  assert.deepEqual(patternsFor(r, ALL_ROWS_SOME_COLUMNS), {});

  // The control: the member beside them gets it all three ways.
  assert.ok(sheetFrames(mate).some((f) => f.ops.some((o) => o.kind === "recurrence")));
  assert.deepEqual(patternsFor(r, MEMBER), { sum1: WEEKLY });
  assert.equal(r.sheetOpsSince(0, MEMBER).at(-1)?.kind, "recurrence");
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("⚠⚠ patterns are PERSISTED and come back on hydration — with their stamps, so a stale write loses", () => {
  const r = room();
  r.applySheetOps("A", [row("sum1", 1), row("sum2", 1), rec("sum1", WEEKLY, 40), rec("sum2", null, 41)], MEMBER);
  const saved = JSON.parse(JSON.stringify(r.persistedSnapshot()));
  assert.equal(saved.sheet[SHEET].recurrences.length, 2, "the patterns were not persisted");

  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate(saved);
  assert.deepEqual(patternsFor(back, MEMBER), { sum1: WEEKLY, sum2: null });
  assert.equal(back.applySheetOps("A", [rec("sum1", FORTNIGHTLY, 39)], MEMBER).accepted.length, 0);
  assert.equal(back.applySheetOps("A", [rec("sum1", FORTNIGHTLY, 42)], MEMBER).accepted.length, 1);
});

test("a snapshot persisted BEFORE wire 1.2.0 (no recurrences key) still hydrates", () => {
  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate({
    room: "project:p1",
    markups: {},
    layers: {},
    sheet: { [SHEET]: { rows: [row("r1", 1)], cells: [], derivedColumnIds: [] } },
    clock: 3,
  });
  assert.deepEqual(back.sheetSnapshot(MEMBER)[SHEET]?.rows.map((o) => o.rowId), ["r1"]);
  assert.deepEqual(patternsFor(back, MEMBER), {});
});
