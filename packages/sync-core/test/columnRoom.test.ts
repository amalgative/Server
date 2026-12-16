/**
 * The `column` op in a sheet room — Sequence 0.6.5's live column sync, wire 1.3.0.
 *
 * The claims, each with the control that keeps it honest:
 *  - a full member's column op is stored, fanned out and served to a joiner; the LATER write wins
 *    per (sheet, column), whole, and a DELETE (`value: null`) is a winner an older add cannot beat;
 *  - it is persisted and comes back on hydration with its STAMPS, deletes included;
 *  - it is not §13.4 history;
 *  - the welcome carries the winners, deletes included, and never the cells of a deleted column;
 *  - all of a batch's column ops travel in ONE frame, FIRST, calendars and recurrences alone LAST —
 *    on the live fan-out and in the reconnect delta;
 *  - only a full member may write one (`role` otherwise), and a delete of a declared-derived column
 *    is refused (`derived-column`);
 *  - a reader is told about a column only if their grant allows it — by every path — and a
 *    column-narrowed reader gets it without `formula` and with `after` rewritten so it never names
 *    a column they may not know.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG, sheetOpFrames } from "../src/room.ts";
import { ALL, DENY_ALL, makeGrant, some } from "@amalgative/protocol";
import type {
  CellOp,
  ColumnOp,
  Grant,
  RecurrenceOp,
  ResourceCalendarOp,
  RowOp,
  ServerMsg,
  SheetOp,
} from "@amalgative/protocol";

const SHEET = "sh1";

function room(derived: string[] | null = []): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  if (derived !== null) r.setDerivedColumns(SHEET, derived);
  return r;
}

function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}
const presence = { name: "n", color: "#fff" };
const sheetFrames = (c: ReturnType<typeof conn>) =>
  c.sent.filter((m) => m.t === "sheetOp") as Extract<ServerMsg, { t: "sheetOp" }>[];
const columnOpsIn = (c: ReturnType<typeof conn>) =>
  sheetFrames(c).flatMap((f) => f.ops).filter((o): o is ColumnOp => o.kind === "column");

const NAME = { name: "Task", type: "text", options: {} };
const COST = { name: "Cost", type: "currency", options: { currency: "USD" } };
const SECRET = { name: "Margin", type: "percent", options: {} };
/** A column whose formula NAMES two others — one of them a column a narrowed reader is not shown. */
const BUDGET = {
  name: "Budget",
  type: "currency",
  formula: "=[Cost]@row * (1 + [Margin]@row)",
  validation: { min: 0 },
  options: { currency: "USD" },
};
const BUDGET_RENAMED = { name: "Forecast", type: "currency", options: { currency: "USD" } };

const col = (
  columnId: string,
  value: Record<string, unknown> | null,
  ts: number,
  after?: string | null,
  author = "A",
): ColumnOp => ({
  kind: "column",
  sheetId: SHEET,
  columnId,
  value,
  ...(after !== undefined ? { after } : {}),
  ts,
  author,
});
const row = (rowId: string, ts = 1): RowOp => ({ kind: "row", sheetId: SHEET, rowId, parentId: null, order: "a0", ts, author: "A" });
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
const rec = (rowId: string, ts: number): RecurrenceOp => ({ kind: "recurrence", sheetId: SHEET, rowId, value: null, ts, author: "A" });

/** A member of the sheet — what `permissionModel.ts` issues to membership. */
const MEMBER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });
/** A member whose role is read-only. */
const VIEWER: Grant = makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true });
/** Every row, some columns — a dynamic view that hides Cost and Margin. */
const COLS_NARROW: Grant = makeGrant({
  role: "editor",
  rows: ALL,
  columns: some(["name", "c_budget", "c_vis", "c_vis2", "c_vis3"]),
  editableColumns: ALL,
  seesRoster: true,
});
/** Some rows, every column — row-narrowed only: column definitions arrive whole. */
const ROWS_NARROW: Grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL, editableColumns: ALL });
/** Some rows, some columns — §14.2's subcontractor. */
const VIEW: Grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["name", "c_budget"]), editableColumns: ["c_budget"] });

/** The column definitions one reader is served, keyed by column id. */
function columnsFor(r: Room, grant: Grant): Record<string, ColumnOp> {
  const out: Record<string, ColumnOp> = {};
  for (const op of r.sheetSnapshot(grant)[SHEET]?.columns ?? []) out[op.columnId] = op;
  return out;
}

/** name ← Cost ← Margin ← Budget: two hidden columns between Budget and the one before them. */
const layout = (): SheetOp[] => [
  col("name", NAME, 1, null),
  col("c_cost", COST, 2, "name"),
  col("c_secret", SECRET, 3, "c_cost"),
  col("c_budget", BUDGET, 4, "c_secret"),
];

// ---------------------------------------------------------------------------
// Store and relay — the control that it works at all
// ---------------------------------------------------------------------------

test("a member's column op is accepted, fanned out to a peer member, and served to a joiner", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.setSheetGrant("A", MEMBER);
  r.setSheetGrant("B", MEMBER);
  r.join(a, presence);
  r.join(b, presence);

  const res = r.applySheetOps("A", [col("c_budget", BUDGET, 4, "name")], MEMBER);
  assert.equal(res.accepted.length, 1);
  assert.equal(res.refused.length, 0);
  assert.deepEqual(columnOpsIn(b), [col("c_budget", BUDGET, 4, "name")], "the peer was not sent the column whole");
  assert.equal(sheetFrames(a).length, 0, "the author was echoed to");
  assert.deepEqual(columnsFor(r, MEMBER), { c_budget: col("c_budget", BUDGET, 4, "name") }, "a joiner is not served it");
});

test("⚠ later write wins per column, WHOLE: an older op is not applied, relayed or served", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [col("c_budget", BUDGET, 10, "name"), col("c_cost", COST, 1, "name")], MEMBER);
  const framesBefore = sheetFrames(b).length;
  assert.equal(r.applySheetOps("Z", [col("c_budget", BUDGET_RENAMED, 4, null, "Z")], MEMBER).accepted.length, 0);
  assert.equal(sheetFrames(b).length, framesBefore, "the losing write was relayed");
  assert.equal(columnsFor(r, MEMBER).c_budget?.value?.name, "Budget");
  // The newer write replaces the whole definition — the formula does not survive a write without one,
  // and the place comes with it.
  r.applySheetOps("A", [col("c_budget", BUDGET_RENAMED, 11, null)], MEMBER);
  assert.deepEqual(columnsFor(r, MEMBER).c_budget, col("c_budget", BUDGET_RENAMED, 11, null));
  // Another column is another entity — untouched.
  assert.deepEqual(columnsFor(r, MEMBER).c_cost, col("c_cost", COST, 1, "name"));
});

test("⚠⚠ a DELETE (value null) wins like any write, is kept, and an OLDER add never resurrects it", () => {
  const r = room();
  r.applySheetOps("A", [col("c_budget", BUDGET, 5, "name")], MEMBER);
  assert.equal(r.applySheetOps("A", [col("c_budget", null, 6)], MEMBER).accepted.length, 1);
  assert.deepEqual(columnsFor(r, MEMBER), { c_budget: col("c_budget", null, 6) }, "the delete was not served");
  // A late, older add — a reconnect's replay — must lose. The reason it is not a sweepable tombstone.
  assert.equal(r.applySheetOps("A", [col("c_budget", BUDGET, 3, "name")], MEMBER).accepted.length, 0);
  r.sweep();
  assert.deepEqual(columnsFor(r, MEMBER), { c_budget: col("c_budget", null, 6) }, "the sweep forgot the delete");
  assert.equal(r.applySheetOps("A", [col("c_budget", BUDGET, 5, "name")], MEMBER).accepted.length, 0);
  // The control: a NEWER add does bring it back.
  assert.equal(r.applySheetOps("A", [col("c_budget", BUDGET, 7, "name")], MEMBER).accepted.length, 1);
  assert.equal(columnsFor(r, MEMBER).c_budget?.value?.name, "Budget");
});

test("⚠ a column, a row spelling its key and a cell spelling its key are three entities", () => {
  const r = room();
  // A row whose id IS `column:c_budget`, and a cell on row `column` whose key spells it too.
  r.applySheetOps(
    "A",
    [row("column:c_budget", 9), row("column", 9), cell("column", "c_budget", "x", 9), col("c_budget", BUDGET, 2, "name")],
    MEMBER,
  );
  const state = r.sheetSnapshot(MEMBER)[SHEET]!;
  assert.deepEqual(state.rows.map((o) => o.rowId).sort(), ["column", "column:c_budget"]);
  assert.equal(state.cells.length, 1);
  assert.deepEqual(Object.keys(columnsFor(r, MEMBER)), ["c_budget"], "the older column lost to a row or a cell");
});

test("a column op is not §13.4 history; the cells beside it are", () => {
  const r = room();
  r.applySheetOps("A", [col("c_budget", BUDGET, 2, "name"), row("r1", 3), cell("r1", "c_budget", "9", 4), col("c_budget", null, 5)], MEMBER);
  assert.deepEqual(r.sheetHistoryFor(MEMBER).map((e) => e.kind), ["row", "cell"]);
});

test("a sheet with no columns serves and persists exactly what it did before wire 1.3.0", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cell("r1", "c1", "x", 2)], MEMBER);
  assert.equal("columns" in r.sheetSnapshot(MEMBER)[SHEET]!, false);
  assert.equal("columns" in r.persistedSnapshot().sheet![SHEET]!, false);
});

// ---------------------------------------------------------------------------
// The welcome
// ---------------------------------------------------------------------------

test("⚠⚠ the welcome carries every winner, DELETES included — and never the cells of a deleted column", () => {
  const r = room();
  r.applySheetOps(
    "A",
    [col("name", NAME, 1, null), col("c_cost", COST, 2, "name"), row("r1", 3), cell("r1", "name", "Pour", 4), cell("r1", "c_cost", "100", 5)],
    MEMBER,
  );
  r.applySheetOps("A", [col("c_cost", null, 6)], MEMBER);
  const state = r.sheetSnapshot(MEMBER)[SHEET]!;
  assert.deepEqual(
    state.columns?.map((o) => [o.columnId, o.value === null ? null : o.value.name]),
    [["name", "Task"], ["c_cost", null]],
    "the joiner was not told the column is deleted",
  );
  assert.deepEqual(state.cells.map((o) => o.columnId), ["name"], "a deleted column's cell was served");
  // Kept underneath, like a deleted row's cells — persisted, so a restart keeps them too…
  assert.deepEqual(r.persistedSnapshot().sheet![SHEET]!.cells.map((o) => o.columnId).sort(), ["c_cost", "name"]);
  // …and a NEWER add brings them back, as a row restore does.
  r.applySheetOps("A", [col("c_cost", COST, 7, "name")], MEMBER);
  assert.deepEqual(r.sheetSnapshot(MEMBER)[SHEET]!.cells.map((o) => o.columnId).sort(), ["c_cost", "name"]);
});

test("a deleted column's cells stay out of the welcome for EVERY reader, narrowed or not", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cell("r1", "c_budget", "9", 2), cell("r1", "name", "x", 2), col("c_budget", null, 3)], MEMBER);
  for (const g of [MEMBER, ROWS_NARROW, COLS_NARROW, VIEW]) {
    assert.ok(
      (r.sheetSnapshot(g)[SHEET]?.cells ?? []).every((o) => o.columnId !== "c_budget"),
      "a deleted column's cell was served to a narrowed reader",
    );
  }
});

test("a sheet holding ONLY columns is served to a reader who may see one — and not at all to one who may see none", () => {
  const r = room();
  r.applySheetOps("A", [col("c_cost", COST, 2, "name")], MEMBER);
  assert.deepEqual(Object.keys(columnsFor(r, MEMBER)), ["c_cost"]);
  assert.equal(r.sheetSnapshot(COLS_NARROW)[SHEET], undefined, "an empty sheet entry told the reader the sheet has columns");
  assert.equal(r.sheetSnapshot(DENY_ALL)[SHEET], undefined);
});

// ---------------------------------------------------------------------------
// Frames — columns first, alone-ops last
// ---------------------------------------------------------------------------

test("sheetOpFrames: [columns?, rest?, ...alone] — columns together and first, calendars and patterns each alone last", () => {
  const plain: SheetOp[] = [row("r1"), cell("r1", "c1", "x")];
  assert.deepEqual(sheetOpFrames(plain), [plain]);
  assert.deepEqual(sheetOpFrames([]), []);
  assert.deepEqual(sheetOpFrames([col("c1", null, 1)]), [[col("c1", null, 1)]]);
  const mixed: SheetOp[] = [
    row("r1"),
    rec("r1", 1),
    col("c1", NAME, 2, null),
    cell("r1", "c1", "x"),
    cal("res_a", 3),
    col("c2", COST, 4, "c1"),
  ];
  assert.deepEqual(sheetOpFrames(mixed), [
    [col("c1", NAME, 2, null), col("c2", COST, 4, "c1")],
    [row("r1"), cell("r1", "c1", "x")],
    [rec("r1", 1)],
    [cal("res_a", 3)],
  ]);
});

test("⚠⚠ live fan-out: a batch's columns arrive in ONE frame, FIRST, before the cells written to them", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps(
    "A",
    [row("r1", 1), cell("r1", "c_new", "x", 2), col("c_new", COST, 3, "name"), rec("r1", 4), col("c_two", NAME, 5, "c_new")],
    MEMBER,
  );
  assert.deepEqual(sheetFrames(b).map((f) => f.ops.map((o) => o.kind)), [
    ["column", "column"],
    ["row", "cell"],
    ["recurrence"],
  ]);
});

test("⚠⚠ reconnect delta: sheetOpsSince split by sheetOpFrames puts every missed column first", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1)], MEMBER);
  const since = 1;
  r.applySheetOps("A", [cell("r1", "c_new", "x", 2)], MEMBER);
  r.applySheetOps("A", [cal("res_a", 3)], MEMBER);
  r.applySheetOps("A", [col("c_new", COST, 4, "name")], MEMBER);
  r.applySheetOps("A", [cell("r1", "name", "y", 5)], MEMBER);
  r.applySheetOps("A", [col("c_new", null, 6)], MEMBER);
  const frames = sheetOpFrames(r.sheetOpsSince(since, MEMBER));
  assert.deepEqual(frames.map((f) => f.map((o) => o.kind)), [["column", "column"], ["cell", "cell"], ["resourceCalendar"]]);
  // The column frame keeps op-log order, so the delete lands after the add.
  assert.deepEqual(frames[0]!.map((o) => (o as ColumnOp).value === null), [false, true]);
});

// ---------------------------------------------------------------------------
// Who may write a column
// ---------------------------------------------------------------------------

test("⚠⚠ a read-only member may not write a column — refused as `role`, and nothing lands", () => {
  const r = room();
  const res = r.applySheetOps("V", [col("c_budget", BUDGET, 5, "name")], VIEWER);
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
  assert.deepEqual(columnsFor(r, MEMBER), {});
  // …but may READ one: a viewer member sees every column, formula and all.
  r.applySheetOps("A", [col("c_budget", BUDGET, 6, "name")], MEMBER);
  assert.deepEqual(columnsFor(r, VIEWER).c_budget, col("c_budget", BUDGET, 6, "name"));
});

test("⚠⚠ only a FULL member may write a column: any narrowed grant is refused `role`, even for a column in view", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), col("c_budget", BUDGET, 2, "name")], MEMBER);
  for (const g of [COLS_NARROW, ROWS_NARROW, VIEW, DENY_ALL]) {
    for (const op of [col("c_budget", BUDGET_RENAMED, 5, "name"), col("c_budget", null, 5), col("c_brand_new", COST, 5)]) {
      const res = r.applySheetOps("S", [op], g);
      assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
    }
  }
  assert.deepEqual(Object.keys(columnsFor(r, MEMBER)), ["c_budget"], "a narrowed grant wrote a column");
  assert.equal(columnsFor(r, MEMBER).c_budget?.value?.name, "Budget");
  // The control: the same subcontractor's ordinary cell write on their own row still lands.
  assert.equal(r.applySheetOps("S", [cell("r1", "c_budget", "5", 3)], VIEW).accepted.length, 1);
});

test("⚠⚠ A5 for definitions: deleting a DECLARED-DERIVED column is refused `derived-column`; renaming or moving it is not", () => {
  const r = room(["start"]);
  r.applySheetOps("A", [col("start", { name: "Start", type: "date", system: "start", options: {} }, 1, "name")], MEMBER);
  const del = r.applySheetOps("A", [col("start", null, 2)], MEMBER);
  assert.deepEqual(del.refused.map((x) => x.reason), [{ ok: false, reason: "derived-column" }]);
  assert.notEqual(columnsFor(r, MEMBER).start?.value, null, "the engine's column was deleted");
  // A rename or a move of a system column is allowed (Sequence's own rule).
  const moved = r.applySheetOps("A", [col("start", { name: "Begins", type: "date", system: "start", options: {} }, 3, null)], MEMBER);
  assert.equal(moved.accepted.length, 1);
  // The control: an ordinary column deletes fine in the same sheet.
  r.applySheetOps("A", [col("c_cost", COST, 4, "name")], MEMBER);
  assert.equal(r.applySheetOps("A", [col("c_cost", null, 5)], MEMBER).accepted.length, 1);
  // ⚠ Permission before A5, as for a cell: a narrowed writer hears `role`, never `derived-column`.
  assert.deepEqual(r.applySheetOps("S", [col("start", null, 6)], VIEW).refused.map((x) => x.reason), [
    { ok: false, reason: "role" },
  ]);
});

test("⚠ fail closed: a DELETE in a sheet whose derived set was never declared is `columns-undeclared`; an add is not refused", () => {
  const r = room(null);
  assert.equal(r.applySheetOps("A", [col("c_cost", COST, 1, "name")], MEMBER).accepted.length, 1);
  assert.deepEqual(r.applySheetOps("A", [col("c_cost", null, 2)], MEMBER).refused.map((x) => x.reason), [
    { ok: false, reason: "columns-undeclared" },
  ]);
  r.setDerivedColumns(SHEET, []);
  assert.equal(r.applySheetOps("A", [col("c_cost", null, 3)], MEMBER).accepted.length, 1);
});

// ---------------------------------------------------------------------------
// Narrowing on the column axis
// ---------------------------------------------------------------------------

test("⚠⚠ a column the reader may not see is NEVER sent — not live, not in a snapshot, not on reconnect", () => {
  const r = room();
  const narrow = conn("N");
  const sub = conn("SUB");
  const mate = conn("MATE");
  r.setSheetGrant("N", COLS_NARROW);
  r.setSheetGrant("SUB", VIEW);
  r.setSheetGrant("MATE", MEMBER);
  for (const c of [narrow, sub, mate]) r.join(c, presence);
  r.applySheetOps("A", layout(), MEMBER);
  r.applySheetOps("A", [col("c_cost", null, 9)], MEMBER); // a delete of a hidden column, too

  const hidden = new Set(["c_cost", "c_secret"]);
  for (const [c, g] of [[narrow, COLS_NARROW], [sub, VIEW]] as const) {
    const live = columnOpsIn(c);
    assert.ok(live.every((o) => !hidden.has(o.columnId)), "a hidden column was fanned out");
    assert.ok(live.every((o) => !hidden.has(String(o.after))), "a hidden column was named in `after`, live");
    const snap = Object.values(columnsFor(r, g));
    assert.ok(snap.every((o) => !hidden.has(o.columnId) && !hidden.has(String(o.after))), "…or in the snapshot");
    const delta = r.sheetOpsSince(0, g).filter((o): o is ColumnOp => o.kind === "column");
    assert.ok(delta.every((o) => !hidden.has(o.columnId) && !hidden.has(String(o.after))), "…or in the reconnect delta");
    // ⚠ Nor in the formula: it names `[Cost]` and `[Margin]`.
    assert.ok(!JSON.stringify([live, snap, delta]).includes("Margin"), "a hidden column's name leaked");
    // The control: the columns in view did arrive by all three paths.
    assert.deepEqual(live.map((o) => o.columnId), ["name", "c_budget"]);
    assert.deepEqual(snap.map((o) => o.columnId).sort(), ["c_budget", "name"]);
    assert.deepEqual(delta.map((o) => o.columnId), ["name", "c_budget"]);
  }
  // The member beside them gets every column, the delete included.
  assert.deepEqual(columnOpsIn(mate).map((o) => o.columnId), ["name", "c_cost", "c_secret", "c_budget", "c_cost"]);
  assert.equal(DENY_ALL.columns.kind, "some");
  assert.equal(r.sheetSnapshot(DENY_ALL)[SHEET]?.columns, undefined);
  assert.deepEqual(r.sheetOpsSince(0, DENY_ALL), []);
});

test("⚠⚠ `after` naming a hidden column is rewritten to the nearest PRECEDING column the reader may see", () => {
  const r = room();
  r.applySheetOps("A", layout(), MEMBER);
  // Budget sits after Margin (hidden), after Cost (hidden), after name: the reader is told "after name".
  assert.equal(columnsFor(r, COLS_NARROW).c_budget?.after, "name");
  const inDelta = r
    .sheetOpsSince(0, COLS_NARROW)
    .find((o): o is ColumnOp => o.kind === "column" && o.columnId === "c_budget");
  assert.equal(inDelta?.after, "name", "the delta named the hidden anchor");
  // A visible anchor is left alone.
  assert.equal(columnsFor(r, COLS_NARROW).name?.after, null);
  // ⚠ The STORED op is untouched: the member still reads "after c_secret".
  assert.equal(columnsFor(r, MEMBER).c_budget?.after, "c_secret");
  assert.equal(r.persistedSnapshot().sheet![SHEET]!.columns!.find((o) => o.columnId === "c_budget")?.after, "c_secret");
});

test("⚠ the walk: start of the sheet → `null`; a broken chain or a loop → `after` dropped (no position)", () => {
  const r = room();
  r.applySheetOps(
    "A",
    [
      // c_first is hidden and first, so c_vis is first of what the reader sees.
      col("c_first", COST, 1, null),
      col("c_vis", NAME, 2, "c_first"),
      // c_vis2 names a column the room holds no op for — a broken chain.
      col("c_vis2", NAME, 3, "c_unknown"),
      // c_x and c_y (both hidden) each sit after the other — a loop concurrent moves can leave.
      col("c_x", COST, 4, "c_y"),
      col("c_y", COST, 5, "c_x"),
      col("c_vis3", NAME, 6, "c_x"),
    ],
    MEMBER,
  );
  const got = columnsFor(r, COLS_NARROW);
  assert.equal(got.c_vis?.after, null);
  assert.equal("after" in got.c_vis2!, false, "a broken chain was not dropped");
  assert.equal("after" in got.c_vis3!, false, "a loop was not dropped (or the walk did not end)");
  // A hidden anchor that is DELETED carries no `after` of its own — dropped too.
  r.applySheetOps("A", [col("c_first", null, 7), col("c_vis", NAME, 8, "c_first")], MEMBER);
  assert.equal("after" in columnsFor(r, COLS_NARROW).c_vis!, false);
});

test("⚠⚠ formula stripped for a COLUMN-narrowed reader only — every path; the rest of the value intact", () => {
  const r = room();
  const narrow = conn("N");
  const rows = conn("R");
  const mate = conn("M");
  r.setSheetGrant("N", COLS_NARROW);
  r.setSheetGrant("R", ROWS_NARROW);
  r.setSheetGrant("M", MEMBER);
  for (const c of [narrow, rows, mate]) r.join(c, presence);
  r.applySheetOps("A", [col("c_budget", BUDGET, 4, "name")], MEMBER);

  const { formula: _f, ...withoutFormula } = BUDGET;
  // Column-narrowed: live, snapshot, delta — formula gone, validation and options kept.
  assert.deepEqual(columnOpsIn(narrow)[0]?.value, withoutFormula);
  assert.deepEqual(columnsFor(r, COLS_NARROW).c_budget?.value, withoutFormula);
  assert.deepEqual((r.sheetOpsSince(0, COLS_NARROW)[0] as ColumnOp).value, withoutFormula);
  assert.deepEqual(columnsFor(r, VIEW).c_budget?.value, withoutFormula);
  // Row-narrowed but every column: untouched, by all three paths.
  assert.deepEqual(columnOpsIn(rows)[0], col("c_budget", BUDGET, 4, "name"));
  assert.deepEqual(columnsFor(r, ROWS_NARROW).c_budget, col("c_budget", BUDGET, 4, "name"));
  assert.deepEqual(r.sheetOpsSince(0, ROWS_NARROW)[0], col("c_budget", BUDGET, 4, "name"));
  // ⚠ Redaction is a COPY: the member, and the store, still hold the formula after the narrowed fan-out.
  assert.equal(columnOpsIn(mate)[0]?.value?.formula, BUDGET.formula);
  assert.equal(columnsFor(r, MEMBER).c_budget?.value?.formula, BUDGET.formula);
  assert.equal(r.persistedSnapshot().sheet![SHEET]!.columns![0]!.value!.formula, BUDGET.formula);
  // A delete has no value to strip, and is still sent to a reader of that column.
  r.applySheetOps("A", [col("c_budget", null, 5)], MEMBER);
  assert.deepEqual(columnsFor(r, COLS_NARROW).c_budget, col("c_budget", null, 5));
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("⚠⚠ columns are PERSISTED and come back on hydration — deletes and stamps too, so a stale add loses", () => {
  const r = room();
  r.applySheetOps("A", [col("c_budget", BUDGET, 40, "name"), col("c_cost", COST, 1, "name"), col("c_cost", null, 41)], MEMBER);
  const saved = JSON.parse(JSON.stringify(r.persistedSnapshot()));
  assert.equal(saved.sheet[SHEET].columns.length, 2, "the columns were not persisted");

  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate(saved);
  assert.deepEqual(columnsFor(back, MEMBER), { c_budget: col("c_budget", BUDGET, 40, "name"), c_cost: col("c_cost", null, 41) });
  assert.equal(back.applySheetOps("A", [col("c_cost", COST, 39, "name")], MEMBER).accepted.length, 0, "a stale add resurrected a deleted column");
  assert.equal(back.applySheetOps("A", [col("c_budget", BUDGET_RENAMED, 39)], MEMBER).accepted.length, 0);
  assert.equal(back.applySheetOps("A", [col("c_budget", BUDGET_RENAMED, 42)], MEMBER).accepted.length, 1);
});

test("a snapshot persisted BEFORE wire 1.3.0 (no columns key) still hydrates", () => {
  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate({
    room: "project:p1",
    markups: {},
    layers: {},
    sheet: { [SHEET]: { rows: [row("r1", 1)], cells: [], derivedColumnIds: [] } },
    clock: 3,
  });
  assert.deepEqual(back.sheetSnapshot(MEMBER)[SHEET]?.rows.map((o) => o.rowId), ["r1"]);
  assert.deepEqual(columnsFor(back, MEMBER), {});
});

// ---------------------------------------------------------------------------
// Writes to a deleted column
// ---------------------------------------------------------------------------

test("⚠⚠ a cell write to a DELETED column is refused `column-deleted`: not stored, not relayed, not in the op-log or history", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [row("r1", 1), col("c_cost", COST, 2, "name"), cell("r1", "c_cost", "100", 3)], MEMBER);
  r.applySheetOps("A", [col("c_cost", null, 4)], MEMBER);
  const framesBefore = sheetFrames(b).length;
  const clockBefore = r.sheetOpsSince(0, MEMBER).length;
  const historyBefore = r.sheetHistoryFor(MEMBER).length;

  // A peer that has not heard of the delete writes to the column — alongside a cell that is fine.
  const res = r.applySheetOps("A", [cell("r1", "c_cost", "250", 5), cell("r1", "name", "Pour", 6)], MEMBER);
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "column-deleted" }]);
  assert.deepEqual(res.accepted.map((o) => (o as CellOp).columnId), ["name"], "the control cell was refused too");
  // Not stored: the persisted cell is still the old one, underneath.
  const saved = r.persistedSnapshot().sheet![SHEET]!.cells.find((o) => o.columnId === "c_cost");
  assert.equal(saved?.value, "100", "the refused value was stored");
  // Not relayed: the peer got exactly one more frame, holding only the accepted cell.
  assert.equal(sheetFrames(b).length, framesBefore + 1);
  assert.deepEqual(sheetFrames(b).at(-1)!.ops.map((o) => (o as CellOp).columnId), ["name"]);
  // Not in the op-log (so no reconnect delta carries it), not history.
  assert.equal(r.sheetOpsSince(0, MEMBER).length, clockBefore + 1);
  assert.equal(r.sheetHistoryFor(MEMBER).length, historyBefore + 1);
});

test("⚠⚠ a NEWER add of the column lifts it — an OLDER add (which loses) does not", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), col("c_cost", COST, 2, "name"), col("c_cost", null, 5)], MEMBER);
  assert.equal(r.applySheetOps("A", [col("c_cost", COST, 4, "name")], MEMBER).accepted.length, 0);
  assert.deepEqual(r.applySheetOps("A", [cell("r1", "c_cost", "1", 6)], MEMBER).refused.map((x) => x.reason), [
    { ok: false, reason: "column-deleted" },
  ]);
  assert.equal(r.applySheetOps("A", [col("c_cost", COST, 7, "name")], MEMBER).accepted.length, 1);
  const res = r.applySheetOps("A", [cell("r1", "c_cost", "2", 8)], MEMBER);
  assert.equal(res.accepted.length, 1, "a re-added column still refused its cells");
  assert.deepEqual(r.sheetSnapshot(MEMBER)[SHEET]!.cells.map((o) => [o.columnId, o.value]), [["c_cost", "2"]]);
});

test("⚠ a delete and a cell in ONE batch: the cell after the delete is refused; a column never defined is not 'deleted'", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), col("c_cost", COST, 2, "name")], MEMBER);
  const res = r.applySheetOps("A", [cell("r1", "c_cost", "before", 3), col("c_cost", null, 4), cell("r1", "c_cost", "after", 5)], MEMBER);
  assert.deepEqual(res.accepted.map((o) => o.kind), ["cell", "column"]);
  assert.deepEqual(res.refused.map((x) => (x.op as CellOp).value), ["after"]);
  // The control: a column the room holds no op for (every pre-1.3.0 column) takes cells as ever.
  assert.equal(r.applySheetOps("A", [cell("r1", "c_legacy", "x", 6)], MEMBER).accepted.length, 1);
});

test("⚠ permission before `column-deleted`: a reader who may not see the column or row hears `column` / `row`, never that it was deleted", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), row("r2", 1), col("c_cost", COST, 2, "name"), col("c_cost", null, 3)], MEMBER);
  // COLS_NARROW may not see c_cost; VIEW may not see row r2.
  assert.deepEqual(r.applySheetOps("N", [cell("r1", "c_cost", "x", 4)], COLS_NARROW).refused.map((x) => x.reason), [
    { ok: false, reason: "column" },
  ]);
  const viewOnDeleted = makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c_cost"]), editableColumns: ["c_cost"] });
  assert.deepEqual(r.applySheetOps("S", [cell("r2", "c_cost", "x", 4)], viewOnDeleted).refused.map((x) => x.reason), [
    { ok: false, reason: "row" },
  ]);
  // …and one who may see both is told the truth, which they were already sent.
  assert.deepEqual(r.applySheetOps("S", [cell("r1", "c_cost", "x", 4)], viewOnDeleted).refused.map((x) => x.reason), [
    { ok: false, reason: "column-deleted" },
  ]);
});
