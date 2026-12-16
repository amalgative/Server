/**
 * The `resourceCalendar` op in a sheet room — Sequence 0.6.5, wire 1.1.0.
 *
 * The claims, each with the control that keeps it honest:
 *  - a member's calendar op is stored, fanned out and served to a joiner; the LATER write wins
 *    per (sheet, person), including a removal (`value: null`);
 *  - it is persisted with the rows and cells and comes back on hydration with its STAMPS, so a
 *    stale write from before a restart still loses (`this.lamport` is write-only in `Room` — see
 *    `commentRoom.test.ts` — so nothing here pretends to test it);
 *  - it travels in a frame of its OWN, so a client that predates the kind loses only the calendar;
 *  - only a reader who sees the whole sheet is sent one or may write one (`mayKnowCalendars`).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG, sheetOpFrames } from "../src/room.ts";
import { ALL, DENY_ALL, makeGrant, some } from "@amalgative/protocol";
import type { CellOp, Grant, ResourceCalendarOp, RowOp, ServerMsg, SheetOp } from "@amalgative/protocol";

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

const LEAVE = { exceptions: [{ date: "2026-01-07", working: false }] };
const PART_TIME = { week: { mon: true, tue: true, wed: false } };

const cal = (resourceId: string, value: Record<string, unknown> | null, ts: number, author = "A"): ResourceCalendarOp => ({
  kind: "resourceCalendar",
  sheetId: SHEET,
  resourceId,
  value,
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

/** A member of the sheet — what `permissionModel.ts` issues to membership. */
const MEMBER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });
/** A member whose role is read-only. */
const VIEWER: Grant = makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true });
/** A dynamic-view recipient — rows narrowed, shown nobody — holding an EDITOR role for its column. */
const VIEW_EDITOR: Grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL, editableColumns: ["c1"] });
/** Every row and column, but issued as a view (no roster) — still not a member. */
const ALL_ROWS_NO_ROSTER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL });

/** The calendars one reader is served, keyed by person. */
function calendarsFor(r: Room, grant: Grant): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const op of r.sheetSnapshot(grant)[SHEET]?.calendars ?? []) out[op.resourceId] = op.value;
  return out;
}

// ---------------------------------------------------------------------------
// Store and relay — the control that it works at all
// ---------------------------------------------------------------------------

test("a member's calendar op is accepted, fanned out to a peer member, and served to a joiner", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.setSheetGrant("A", MEMBER);
  r.setSheetGrant("B", MEMBER);
  r.join(a, presence);
  r.join(b, presence);

  const res = r.applySheetOps("A", [cal("res_alice", LEAVE, 5)], MEMBER);
  assert.equal(res.accepted.length, 1);
  assert.equal(res.refused.length, 0);

  const got = sheetFrames(b);
  assert.equal(got.length, 1, "the peer was not sent the calendar");
  assert.deepEqual(got[0]!.ops, [cal("res_alice", LEAVE, 5)]);
  assert.equal(sheetFrames(a).length, 0, "the author was echoed to");
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: LEAVE }, "a joiner is not served the calendar");
});

test("⚠ later write wins per person: an OLDER op is not applied, relayed, or served", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [cal("res_alice", PART_TIME, 10)], MEMBER);
  const stale = r.applySheetOps("A", [cal("res_alice", LEAVE, 4, "Z")], MEMBER);
  assert.equal(stale.accepted.length, 0, "an older calendar beat a newer one");
  assert.equal(sheetFrames(b).length, 1, "the losing write was relayed");
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: PART_TIME });
  // …and the calendar is ONE value: the newer write replaces it whole, nothing merges.
  r.applySheetOps("A", [cal("res_alice", LEAVE, 11)], MEMBER);
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: LEAVE });
  // Another person is another entity — untouched by Alice's writes.
  r.applySheetOps("A", [cal("res_bob", PART_TIME, 2)], MEMBER);
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: LEAVE, res_bob: PART_TIME });
});

test("⚠ a REMOVAL (value null) wins like any write, and is kept so a joiner learns it", () => {
  const r = room();
  r.applySheetOps("A", [cal("res_alice", LEAVE, 5)], MEMBER);
  assert.equal(r.applySheetOps("A", [cal("res_alice", null, 6)], MEMBER).accepted.length, 1);
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: null }, "the removal was not served");
  // An older set arriving late must not bring it back — the reason it is not a sweepable tombstone.
  assert.equal(r.applySheetOps("A", [cal("res_alice", PART_TIME, 3)], MEMBER).accepted.length, 0);
  r.sweep();
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: null });
});

test("⚠ a row whose id IS `resourceCalendar:<x>` and the calendar of person <x> do not collide", () => {
  const r = room();
  r.applySheetOps("A", [row("resourceCalendar:res_alice", 9), cal("res_alice", LEAVE, 1)], MEMBER);
  const state = r.sheetSnapshot(MEMBER)[SHEET]!;
  assert.deepEqual(state.rows.map((o) => o.rowId), ["resourceCalendar:res_alice"]);
  assert.deepEqual(state.calendars?.map((o) => o.resourceId), ["res_alice"], "the older calendar lost to a ROW");
});

test("a calendar is not §13.4 history — an entry is about a row, and a calendar has none", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cal("res_alice", LEAVE, 2)], MEMBER);
  const kinds = r.sheetHistoryFor(MEMBER).map((e) => e.kind);
  assert.deepEqual(kinds, ["row"]);
});

test("a sheet with no calendars serves and persists exactly what it did before wire 1.1.0", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cell("r1", "c1", "x", 2)], MEMBER);
  assert.equal("calendars" in r.sheetSnapshot(MEMBER)[SHEET]!, false);
  assert.equal("calendars" in r.persistedSnapshot().sheet![SHEET]!, false);
});

// ---------------------------------------------------------------------------
// Frames — the compatibility rule
// ---------------------------------------------------------------------------

test("⚠⚠ a calendar mixed into a batch is fanned out in a frame of its OWN, after the rest", () => {
  // A Sequence build before 1.1.0 drops a whole frame naming an unknown kind. Mixed, a
  // colleague's leave would cost that client the row and the cell beside it.
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [row("r1", 1), cal("res_alice", LEAVE, 2), cell("r1", "c1", "x", 3), cal("res_bob", null, 4)], MEMBER);
  const kinds = sheetFrames(b).map((f) => f.ops.map((o) => o.kind));
  assert.deepEqual(kinds, [["row", "cell"], ["resourceCalendar"], ["resourceCalendar"]]);
});

test("sheetOpFrames: no calendars → one frame, unchanged; nothing → no frame at all", () => {
  const plain: SheetOp[] = [row("r1"), cell("r1", "c1", "x")];
  assert.deepEqual(sheetOpFrames(plain), [plain]);
  assert.deepEqual(sheetOpFrames([]), []);
  assert.deepEqual(sheetOpFrames([cal("x", null, 1)]), [[cal("x", null, 1)]]);
});

// ---------------------------------------------------------------------------
// Who may know and write a calendar
// ---------------------------------------------------------------------------

test("⚠⚠ a read-only member may not write a calendar — refused as `role`, and nothing lands", () => {
  const r = room();
  const res = r.applySheetOps("V", [cal("res_alice", LEAVE, 5)], VIEWER);
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
  assert.deepEqual(calendarsFor(r, MEMBER), {});
});

test("⚠⚠ a dynamic-view recipient may not write one EVEN AS AN EDITOR, and the reason names no row", () => {
  const r = room();
  for (const g of [VIEW_EDITOR, ALL_ROWS_NO_ROSTER, DENY_ALL]) {
    const res = r.applySheetOps("S", [cal("res_alice", LEAVE, 5)], g);
    assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "role" }]);
  }
  assert.deepEqual(calendarsFor(r, MEMBER), {}, "a narrowed grant wrote somebody's calendar");
  // The control: the same recipient's ordinary cell write on their own row still lands.
  r.applySheetOps("A", [row("r1", 1)], MEMBER);
  assert.equal(r.applySheetOps("S", [cell("r1", "c1", "ok", 2)], VIEW_EDITOR).accepted.length, 1);
});

test("⚠⚠ a narrowed reader is never SENT a calendar — not live, not in a snapshot, not on reconnect", () => {
  const r = room();
  const sub = conn("SUB");
  const mate = conn("MATE");
  r.setSheetGrant("SUB", VIEW_EDITOR);
  r.setSheetGrant("MATE", MEMBER);
  r.join(sub, presence);
  r.join(mate, presence);
  const before = 0;
  r.applySheetOps("A", [row("r1", 1), cal("res_alice", LEAVE, 2)], MEMBER);

  const subKinds = sheetFrames(sub).flatMap((f) => f.ops.map((o) => o.kind));
  assert.deepEqual(subKinds, ["row"], "the narrowed reader was sent a calendar live");
  assert.deepEqual(calendarsFor(r, VIEW_EDITOR), {}, "…or in their snapshot");
  assert.deepEqual(r.sheetOpsSince(before, VIEW_EDITOR).map((o) => o.kind), ["row"], "…or in their reconnect delta");

  // The control: the member beside them gets all three.
  assert.ok(sheetFrames(mate).some((f) => f.ops.some((o) => o.kind === "resourceCalendar")));
  assert.deepEqual(calendarsFor(r, MEMBER), { res_alice: LEAVE });
  assert.deepEqual(r.sheetOpsSince(before, MEMBER).map((o) => o.kind), ["row", "resourceCalendar"]);
});

test("⚠ a sheet holding ONLY calendars does not appear at all to a reader who may not know them", () => {
  const r = room();
  r.applySheetOps("A", [cal("res_alice", LEAVE, 2)], MEMBER);
  assert.equal(r.sheetSnapshot(VIEW_EDITOR)[SHEET], undefined);
  assert.ok(r.sheetSnapshot(MEMBER)[SHEET], "the control: a member sees the sheet");
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("⚠⚠ calendars are PERSISTED and come back on hydration — with their stamps, so a stale write loses", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cal("res_alice", LEAVE, 40), cal("res_bob", null, 41)], MEMBER);
  const saved = JSON.parse(JSON.stringify(r.persistedSnapshot()));
  assert.equal(saved.sheet[SHEET].calendars.length, 2, "the calendars were not persisted");

  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate(saved);
  assert.deepEqual(calendarsFor(back, MEMBER), { res_alice: LEAVE, res_bob: null });
  // A stale write from before the restart must still lose: the stamps came back with the values.
  assert.equal(back.applySheetOps("A", [cal("res_alice", PART_TIME, 39)], MEMBER).accepted.length, 0);
  assert.equal(back.applySheetOps("A", [cal("res_alice", PART_TIME, 42)], MEMBER).accepted.length, 1);
});

test("a snapshot persisted BEFORE wire 1.1.0 (no calendars key) still hydrates", () => {
  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate({
    room: "project:p1",
    markups: {},
    layers: {},
    sheet: { [SHEET]: { rows: [row("r1", 1)], cells: [], derivedColumnIds: [] } },
    clock: 3,
  });
  assert.deepEqual(back.sheetSnapshot(MEMBER)[SHEET]?.rows.map((o) => o.rowId), ["r1"]);
  assert.deepEqual(calendarsFor(back, MEMBER), {});
});
