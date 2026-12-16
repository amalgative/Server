import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG } from "../src/room.ts";
import { ALL, makeGrant, some } from "@amalgative/protocol";
import type { Grant, SheetOp } from "@amalgative/protocol";

const SHEET = "sh1";

function room(): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  r.setDerivedColumns(SHEET, []);
  return r;
}

const MEMBER: Grant = makeGrant({
  role: "editor",
  rows: ALL,
  columns: ALL,
  editableColumns: ALL,
  seesRoster: true,
});

const NARROWED_EDITOR: Grant = makeGrant({
  role: "editor",
  rows: some(["r-visible"]),
  columns: ALL,
  editableColumns: ALL,
  seesRoster: false,
});

test("cell write to a deleted row is refused `row-deleted` and not stored or added to history; newer row add lifts it", () => {
  const r = room();
  const initialRow: SheetOp = { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "a0", ts: 1, author: "A" };
  const delRow: SheetOp = { kind: "rowDelete", sheetId: SHEET, rowId: "r1", ts: 2, author: "A" };
  assert.equal(r.applySheetOps("cA", [initialRow, delRow], MEMBER, "A").accepted.length, 2);

  const staleCell: SheetOp = { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "late", ts: 3, author: "B" };
  const res = r.applySheetOps("cB", [staleCell], MEMBER, "B");
  assert.equal(res.accepted.length, 0);
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "row-deleted" }]);

  // Cell was never stored
  const snap = r.sheetSnapshot(MEMBER);
  assert.equal(snap[SHEET]?.cells.some((c) => c.rowId === "r1"), false);

  // Newer row add lifts the delete tombstone so cells can be written again
  const restoredRow: SheetOp = { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "a0", ts: 4, author: "A" };
  const newCell: SheetOp = { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "alive", ts: 5, author: "B" };
  const afterRestore = r.applySheetOps("cA", [restoredRow, newCell], MEMBER, "A");
  assert.equal(afterRestore.accepted.length, 2);
  assert.equal(r.sheetSnapshot(MEMBER)[SHEET]?.cells.find((c) => c.rowId === "r1")?.value, "alive");
});

test("permission gate runs before `row-deleted`: unauthorized writer hears `row`, never `row-deleted`", () => {
  const r = room();
  const rowHidden: SheetOp = { kind: "row", sheetId: SHEET, rowId: "r-hidden", parentId: null, order: "a0", ts: 1, author: "A" };
  const delHidden: SheetOp = { kind: "rowDelete", sheetId: SHEET, rowId: "r-hidden", ts: 2, author: "A" };
  r.applySheetOps("cA", [rowHidden, delHidden], MEMBER, "A");

  const writeAttempt: SheetOp = { kind: "cell", sheetId: SHEET, rowId: "r-hidden", columnId: "c1", value: "probe", ts: 3, author: "C" };
  const res = r.applySheetOps("cC", [writeAttempt], NARROWED_EDITOR, "C");
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "row" }]);
});
