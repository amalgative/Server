/**
 * The sheet room — `amalgative_manage` `docs/hosting.md` §2.1/§2.6, `plan.md` D6.
 *
 * These tests are deliberately adversarial about permission, because
 * `sheetPermissions.ts` says what is at stake in as many words: dynamic views are
 * how a subcontractor sees their twelve rows of a four-hundred-row programme, and
 * §8.8 names one subcontractor seeing another's schedule of values as the worst
 * disclosure this product could make. So most of what follows is not "does it
 * work" but "can a reader get something they were not granted".
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG } from "../src/room.ts";
import { ALL, DENY_ALL, makeGrant, some } from "@amalgative/protocol";
import type { CellOp, Grant, RowOp, RowDeleteOp, ServerMsg, SheetOp } from "@amalgative/protocol";

const SHEET = "sh1";

/**
 * A room whose sheet has DECLARED that none of its columns are derived.
 *
 * ⚠ The declaration is not optional and not a default — A5's gate refuses every
 * cell op for a sheet nothing has declared for (`columns-undeclared`), so a host
 * that forgets the call cannot be mistaken for a sheet with no formulas. These
 * fixtures declare an empty set because they are about permission and convergence
 * rather than A5; the A5 block at the bottom builds its own rooms and declares
 * real ids. `undeclaredRoom()` is the third case, tested there too.
 */
function room(now = () => 1000): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now });
  r.setDerivedColumns(SHEET, []);
  return r;
}

/** A room that has declared nothing — A5's fail-closed case. */
function undeclaredRoom(now = () => 1000): Room {
  return new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now });
}

/** A connection that records what it was sent. */
function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}

const presence = { name: "n", color: "#fff" };

const cell = (rowId: string, columnId: string, value: unknown, ts = 1, author = "A"): CellOp => ({
  kind: "cell",
  sheetId: SHEET,
  rowId,
  columnId,
  value: value as CellOp["value"],
  ts,
  author,
});

const row = (rowId: string, ts = 1, author = "A"): RowOp => ({
  kind: "row",
  sheetId: SHEET,
  rowId,
  parentId: null,
  order: "a0",
  ts,
  author,
});

const rowDelete = (rowId: string, ts = 1, author = "A"): RowDeleteOp => ({
  kind: "rowDelete",
  sheetId: SHEET,
  rowId,
  ts,
  author,
});

/**
 * One sheet's state for one reader, asserting the sheet is there.
 *
 * ⚠ A helper rather than `[SHEET]!` at every call site: the `!` would also
 * silence the case where the room legitimately holds NO sheet, and "the reader
 * got nothing" is a result several of these tests are specifically about. This
 * fails loudly instead.
 */
function stateOf(r: Room, grant: Grant) {
  const state = r.sheetSnapshot(grant)[SHEET];
  assert.ok(state, `the room holds no sheet "${SHEET}"`);
  return state;
}

/** An owner over everything — the "no filtering" case, stated explicitly. */
const OWNER: Grant = makeGrant({ role: "owner", rows: ALL, columns: ALL, editableColumns: [] });
const ownerWritingAll = (columns: string[]): Grant =>
  makeGrant({ role: "owner", rows: ALL, columns: ALL, editableColumns: columns });

// ---------------------------------------------------------------------------
// The additive property — the reason this shape was chosen
// ---------------------------------------------------------------------------

test("the markup surface is untouched — a doc room still behaves exactly as before", () => {
  const r = room();
  const c = conn("A");
  r.join(c, presence);
  // A sheet room and a doc room are never the same instance, but prove the sheet
  // state cannot leak into what an editor client is sent.
  r.applySheetOps("A", [row("r1"), cell("r1", "c1", "x")], ownerWritingAll(["c1"]));
  const snap = r.snapshot();
  assert.deepEqual(snap.markups, {}, "sheet ops leaked into the markup snapshot");
  assert.equal(snap.sheet, undefined, "snapshot() must stay the safe, markup-only one");
});

// ---------------------------------------------------------------------------
// Storage and hydration — plan.md A16
// ---------------------------------------------------------------------------

test("persistedSnapshot carries the sheet, and a fresh room hydrates from it", () => {
  const a = room();
  a.applySheetOps("A", [row("r1"), cell("r1", "c1", "hello")], ownerWritingAll(["c1"]));
  const persisted = a.persistedSnapshot();
  assert.ok(persisted.sheet, "nothing to persist — a restart would lose the sheet");

  const b = room();
  b.hydrate(persisted);
  const state = stateOf(b, OWNER);
  assert.equal(state.rows.length, 1);
  assert.equal(state.cells.length, 1);
  assert.equal(state.cells[0]!.value, "hello");
});

/**
 * ⚠ The failure this guards is invisible until the first write after a restart:
 * if hydration does not observe the ops' timestamps, the room's Lamport clock
 * restarts near zero and the next server-side write is stamped BEHIND the state
 * it is editing — so it loses its own race and the edit silently vanishes.
 */
test("⚠ hydration observes the ops' Lamport stamps, so the first write after a restart wins", () => {
  const a = room();
  a.applySheetOps("A", [row("r1"), cell("r1", "c1", "old", 5_000)], ownerWritingAll(["c1"]));
  const b = room();
  b.hydrate(a.persistedSnapshot());
  // A client that remembers ts 5000 writes at 5001 — must win.
  const res = b.applySheetOps("B", [cell("r1", "c1", "new", 5_001, "B")], ownerWritingAll(["c1"]));
  assert.equal(res.accepted.length, 1, "the post-restart write lost to the state it was editing");
  assert.equal(stateOf(b, OWNER).cells[0]!.value, "new");
});

test("a stale write loses, and is not reported as refused — a loss is not a refusal", () => {
  const r = room();
  const g = ownerWritingAll(["c1"]);
  r.applySheetOps("A", [row("r1"), cell("r1", "c1", "newer", 200)], g);
  const res = r.applySheetOps("B", [cell("r1", "c1", "older", 100, "B")], g);
  assert.deepEqual(res.accepted, [], "a stale write was accepted");
  assert.deepEqual(res.refused, [], "an LWW loss must not be reported as a permission refusal");
  assert.equal(stateOf(r, OWNER).cells[0]!.value, "newer");
});

// ---------------------------------------------------------------------------
// Reading — invariant 6
// ---------------------------------------------------------------------------

test("a reader sees only their rows and their columns", () => {
  const r = room();
  const g = ownerWritingAll(["c1", "c2"]);
  r.applySheetOps(
    "A",
    [row("r1"), row("r2"), cell("r1", "c1", 1), cell("r1", "c2", 2), cell("r2", "c1", 3)],
    g,
  );
  const sub = makeGrant({ role: "viewer", rows: some(["r1"]), columns: some(["c1"]) });
  const state = stateOf(r, sub);
  assert.deepEqual(state.rows.map((x) => x.rowId), ["r1"]);
  assert.deepEqual(
    state.cells.map((c) => [c.rowId, c.columnId, c.value]),
    [["r1", "c1", 1]],
    "the reader received a cell outside their grant",
  );
});

/**
 * ⚠ The property `sheetPermissions.ts` says the module exists to keep: the
 * snapshot and the ops that follow it must be narrowed the SAME way, or a reader
 * assembles from ops alone a row they were never sent.
 */
test("⚠ the snapshot and the op stream are narrowed identically", () => {
  const r = room();
  const g = ownerWritingAll(["c1", "c2"]);
  const ops: SheetOp[] = [
    row("r1"),
    row("r2"),
    cell("r1", "c1", 1),
    cell("r1", "c2", 2),
    cell("r2", "c1", 3),
    cell("r2", "c2", 4),
  ];
  r.applySheetOps("A", ops, g);
  const sub = makeGrant({ role: "viewer", rows: some(["r1"]), columns: some(["c1"]) });

  const fromSnapshot = stateOf(r, sub)
    .cells.map((c) => `${c.rowId}:${c.columnId}`)
    .sort();
  const fromOps = r
    .sheetOpsSince(0, sub)
    .filter((o): o is CellOp => o.kind === "cell")
    .map((c) => `${c.rowId}:${c.columnId}`)
    .sort();
  assert.deepEqual(fromOps, fromSnapshot, "the two paths disagree — a reader could assemble more");
});

test("⚠ a reader with no grant at all receives NOTHING — the surface fails closed", () => {
  const r = room();
  r.applySheetOps("A", [row("r1"), cell("r1", "c1", 1)], ownerWritingAll(["c1"]));
  // Not "everything" — the whole security posture of the surface.
  assert.deepEqual(r.sheetGrantOf("never-granted"), DENY_ALL);
  const state = stateOf(r, DENY_ALL);
  assert.deepEqual(state.rows, []);
  assert.deepEqual(state.cells, []);
  assert.deepEqual(r.sheetOpsSince(0, DENY_ALL), []);
});

test("cells of a deleted row are not served, but survive for restore (§13.4)", () => {
  const r = room();
  const g = ownerWritingAll(["c1"]);
  r.applySheetOps("A", [row("r1"), cell("r1", "c1", 1)], g);
  r.applySheetOps("A", [rowDelete("r1", 10)], g);
  const state = stateOf(r, OWNER);
  assert.deepEqual(state.rows, [], "the row survived its own delete");
  assert.deepEqual(state.cells, [], "cells of a deleted row were served with no row to attach to");
  // Re-created before the sweep: the cell comes back with it.
  r.applySheetOps("A", [row("r1", 20)], g);
  assert.equal(stateOf(r, OWNER).cells.length, 1, "restore lost the row's cells");
});

// ---------------------------------------------------------------------------
// Writing — every gate
// ---------------------------------------------------------------------------

test("a viewer cannot write, whatever else their grant says", () => {
  const r = room();
  const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL, editableColumns: ["c1"] });
  const res = r.applySheetOps("V", [cell("r1", "c1", 1)], viewer);
  assert.deepEqual(res.accepted, []);
  assert.equal(res.refused[0]!.reason.ok, false);
  assert.equal((res.refused[0]!.reason as { reason: string }).reason, "role");
});

/**
 * ⚠ §2.6's stated case: "a dynamic view granting % Complete would let someone
 * write % Complete on all four hundred rows, having been shown twelve."
 */
test("⚠ a write to an invisible ROW is refused even when the column is editable", () => {
  const r = room();
  const sub = makeGrant({
    role: "editor",
    rows: some(["r1"]),
    columns: ALL,
    editableColumns: ["c1"],
  });
  const res = r.applySheetOps("S", [cell("r1", "c1", 1), cell("r99", "c1", 2)], sub);
  assert.equal(res.accepted.length, 1, "the visible row's write should have landed");
  assert.equal(res.refused.length, 1, "the invisible row's write was accepted");
  assert.equal((res.refused[0]!.reason as { reason: string }).reason, "row");
});

test("a write to a visible but read-only column is refused", () => {
  const r = room();
  const g = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ["c1"] });
  const res = r.applySheetOps("S", [cell("r1", "c2", 1)], g);
  assert.equal((res.refused[0]!.reason as { reason: string }).reason, "readonly-column");
});

/**
 * ⚠ Deleting a row you cannot see would be the one write that ignored the whole
 * filter — and it is the most destructive one available.
 */
test("⚠ a row op and a row DELETE are both gated on the row axis", () => {
  const r = room();
  const sub = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL, editableColumns: [] });
  const res = r.applySheetOps("S", [row("r99"), rowDelete("r99")], sub);
  assert.deepEqual(res.accepted, [], "a row outside the grant was created or deleted");
  assert.equal(res.refused.length, 2);
  for (const ref of res.refused) {
    assert.equal((ref.reason as { reason: string }).reason, "row");
  }
});

/**
 * ⚠ The subtle one. If a refused op's timestamp is observed, an unauthorised
 * client can drag the room's Lamport clock arbitrarily far forward and make every
 * subsequent legitimate write lose its race — a denial of service that looks like
 * data loss, from a client that was never allowed to write at all.
 */
test("⚠ a REFUSED op does not advance the room's Lamport clock", () => {
  const r = room();
  const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL });
  r.applySheetOps("V", [cell("r1", "c1", "evil", 9_999_999)], viewer);
  // A legitimate editor writing at a normal timestamp must still win.
  const g = ownerWritingAll(["c1"]);
  const res = r.applySheetOps("A", [row("r1", 2), cell("r1", "c1", "good", 2)], g);
  assert.equal(res.accepted.length, 2, "a refused op poisoned the clock and starved a real write");
  assert.equal(stateOf(r, OWNER).cells[0]!.value, "good");
});

// ---------------------------------------------------------------------------
// Fan-out — per reader, not per room
// ---------------------------------------------------------------------------

test("⚠ each member is fanned out only what THEIR grant allows", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.join(a, presence);
  r.join(b, presence);
  // B may see r1/c1 only.
  r.setSheetGrant("B", makeGrant({ role: "viewer", rows: some(["r1"]), columns: some(["c1"]) }));
  a.sent.length = 0;
  b.sent.length = 0;

  r.applySheetOps(
    "A",
    [row("r1"), row("r2"), cell("r1", "c1", 1), cell("r1", "c2", 2), cell("r2", "c1", 3)],
    ownerWritingAll(["c1", "c2"]),
  );

  const frames = b.sent.filter((m) => m.t === "sheetOp") as Extract<ServerMsg, { t: "sheetOp" }>[];
  assert.equal(frames.length, 1, "B should get exactly one narrowed frame");
  const got = frames[0]!.ops.map((o) =>
    o.kind === "cell"
      ? `${o.rowId}:${o.columnId}`
      : o.kind === "resourceCalendar" || o.kind === "column" || o.kind === "scenario"
        ? o.kind
        : o.rowId,
  );
  assert.deepEqual(got.sort(), ["r1", "r1:c1"], "B was sent something outside their grant");
  assert.equal(a.sent.filter((m) => m.t === "sheetOp").length, 0, "the writer was echoed to");
});

test("⚠ a member whose narrowed list is empty is sent NOTHING, not an empty frame", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.join(a, presence);
  r.join(b, presence);
  r.setSheetGrant("B", makeGrant({ role: "viewer", rows: some(["r1"]), columns: some(["c1"]) }));
  b.sent.length = 0;
  // Everything here is outside B's grant.
  r.applySheetOps("A", [row("r2"), cell("r2", "c9", 1)], ownerWritingAll(["c9"]));
  assert.deepEqual(
    b.sent.filter((m) => m.t === "sheetOp"),
    [],
    "an empty frame still says 'something changed somewhere you cannot see'",
  );
});

test("a joined member with no grant set is fanned out nothing", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.join(a, presence);
  r.join(b, presence);
  b.sent.length = 0;
  r.applySheetOps("A", [row("r1"), cell("r1", "c1", 1)], ownerWritingAll(["c1"]));
  assert.deepEqual(b.sent.filter((m) => m.t === "sheetOp"), [], "a grantless member was sent data");
});

// ---------------------------------------------------------------------------
// Keys, tombstones, sweeping
// ---------------------------------------------------------------------------

/**
 * ⚠ Rows and cells live in SEPARATE collections so a row id containing a colon
 * cannot collide with another row's cell. `entityKey` must stay byte-identical to
 * Manage's (`CLAUDE.md`), so this could not be fixed by changing the key.
 */
test("⚠ a row id containing a colon does not collide with another row's cell", () => {
  const r = room();
  const g = ownerWritingAll(["c1"]);
  // `entityKey` gives the row "a:c1" and the cell (row "a", column "c1") the SAME
  // id string. Both rows are created, so the cell is not dropped as an orphan —
  // the first draft of this test forgot row "a" and failed for that reason
  // instead, which would have read as the collision it was looking for.
  r.applySheetOps(
    "A",
    [row("a:c1", 1), row("a", 1), cell("a", "c1", "cell-value", 2)],
    g,
  );
  const state = stateOf(r, OWNER);
  assert.deepEqual(
    state.rows.map((x) => x.rowId).sort(),
    ["a", "a:c1"],
    "a row was overwritten by the cell that shares its key",
  );
  assert.equal(state.cells.length, 1, "the cell was overwritten by the row sharing its key");
  assert.equal(state.cells[0]!.value, "cell-value");
});

test("a row tombstone is swept past the grace window", () => {
  let now = 1000;
  const r = room(() => now);
  const g = ownerWritingAll(["c1"]);
  r.applySheetOps("A", [row("r1"), rowDelete("r1", 2)], g);
  assert.equal(r.sweep(), 0, "swept inside the grace window");
  now += DEFAULT_ROOM_CONFIG.tombstoneGraceMs + 1;
  assert.equal(r.sweep(), 1, "the tombstone outlived its grace window");
});

test("sheet ops share the room's clock, so `since` replay works", () => {
  const r = room();
  const g = ownerWritingAll(["c1"]);
  r.applySheetOps("A", [row("r1")], g);
  const afterFirst = r.snapshot().clock;
  r.applySheetOps("A", [cell("r1", "c1", 1, 2)], g);
  const later = r.sheetOpsSince(afterFirst, OWNER);
  assert.equal(later.length, 1, "since-replay did not see the later op alone");
  assert.equal(later[0]!.kind, "cell");
});

// ---------------------------------------------------------------------------
// Presence — `docs/hosting.md` §2.6, both axes, at one chokepoint
// ---------------------------------------------------------------------------

const at = (rowId: string | null, columnId: string | null, editing = false) => ({
  sheetId: SHEET,
  rowId,
  columnId,
  editing,
});

/** Presence for somebody working in a sheet, versus `presence` (an editor client). */
const sheetPresence = (rowId: string | null, columnId: string | null, editing = false) => ({
  name: "n",
  color: "#fff",
  sheet: at(rowId, columnId, editing),
});

/** Every `presence` frame this connection was sent, newest last. */
const rostersOf = (c: { sent: ServerMsg[] }) =>
  c.sent.filter((m): m is Extract<ServerMsg, { t: "presence" }> => m.t === "presence");

test("⚠ a DOC room's roster is untouched — the control for everything below", () => {
  // The discriminator is `sheetGrants` being empty. If it were anything else,
  // DENY_ALL would collapse the editor's shipping presence to one member the
  // moment this shipped, and the editor's own tests would not notice: they never
  // set a grant, so they would be the collapsed case rather than the control.
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.join(a, presence);
  r.join(b, presence);
  assert.deepEqual(
    r.rosterFor("A").map((m) => m.clientId),
    ["A", "B"],
  );
  r.broadcastPresence();
  const last = rostersOf(a).at(-1);
  assert.deepEqual(last?.members.map((m) => m.clientId), ["A", "B"]);
});

test("⚠ §14.2 — a dynamic-view recipient is sent nobody but themselves", () => {
  // "…or each other." The roster is the one payload that is about people rather
  // than rows, so no cell filter can catch this: there is nothing in a rival
  // subcontractor's NAME to narrow.
  const r = room();
  const sub = conn("SUB");
  const pm = conn("PM");
  r.setSheetGrant("SUB", makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c1"]) }));
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(sub, sheetPresence("r1", "c1"));
  r.join(pm, sheetPresence("r9", "c9"));
  r.broadcastPresence();
  assert.deepEqual(rostersOf(sub).at(-1)?.members.map((m) => m.clientId), ["SUB"]);
  assert.deepEqual(
    rostersOf(pm).at(-1)?.members.map((m) => m.clientId),
    ["SUB", "PM"],
    "…while real membership still sees the team",
  );
});

test("⚠ one broadcast, one payload PER member — not the union of what any may see", () => {
  const r = room();
  const sub = conn("SUB");
  const pm = conn("PM");
  // Both see the roster; they differ only in which rows and columns they hold.
  r.setSheetGrant(
    "SUB",
    makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c1"]), seesRoster: true }),
  );
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(sub, sheetPresence("r1", "c1"));
  r.join(pm, sheetPresence("r9", "c9", true));
  r.broadcastPresence();

  const subSees = rostersOf(sub).at(-1)!.members.find((m) => m.clientId === "PM");
  assert.deepEqual(
    subSees?.presence.sheet,
    at(null, null, false),
    "the PM is on a row the subcontractor may not see, so the position and the editing mark both go",
  );
  const pmSees = rostersOf(pm).at(-1)!.members.find((m) => m.clientId === "SUB");
  assert.deepEqual(pmSees?.presence.sheet, at("r1", "c1"), "…and the PM sees the real anchor");
});

test("⚠ a column the reader may not see is withheld, and the row stays", () => {
  const r = room();
  const sub = conn("SUB");
  const pm = conn("PM");
  r.setSheetGrant(
    "SUB",
    makeGrant({ role: "editor", rows: ALL, columns: some(["c1"]), seesRoster: true }),
  );
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(sub, sheetPresence("r1", "c1"));
  r.join(pm, sheetPresence("r1", "cost", true));
  r.broadcastPresence();
  const seen = rostersOf(sub).at(-1)!.members.find((m) => m.clientId === "PM");
  assert.deepEqual(
    seen?.presence.sheet,
    at("r1", null, false),
    "which is byte-identical to the PM having selected the whole row",
  );
});

test("⚠ the roster in the JOINER's welcome is narrowed too", () => {
  // `join()` returns the roster that goes straight into the `welcome` frame. It
  // was the third emission site — and the one a separate broadcastSheetPresence()
  // would have left to be remembered.
  const r = room();
  const pm = conn("PM");
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(pm, sheetPresence("r9", "c9"));

  const sub = conn("SUB");
  r.setSheetGrant("SUB", makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c1"]) }));
  const res = r.join(sub, sheetPresence("r1", "c1"));
  assert.deepEqual(
    res.members.map((m) => m.clientId),
    ["SUB"],
    "a view recipient's own welcome must not list the room",
  );
});

test("⚠ a grant set AFTER join fails closed — the joiner sees only themselves", () => {
  // The ordering requirement stated on `rosterFor`, asserted rather than
  // documented. Getting it wrong must produce a reader who sees too little and
  // says so, never one who was handed the room for one frame.
  const r = room();
  const pm = conn("PM");
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(pm, sheetPresence("r1", "c1"));

  const late = conn("LATE");
  const res = r.join(late, sheetPresence("r1", "c1"));
  assert.deepEqual(res.members.map((m) => m.clientId), ["LATE"]);
  // …and once the grant lands, the next broadcast is correct.
  r.setSheetGrant("LATE", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.broadcastPresence();
  assert.deepEqual(rostersOf(late).at(-1)?.members.map((m) => m.clientId), ["PM", "LATE"]);
});

test("⚠ narrowing one member's roster does not narrow it for the next", () => {
  // The room narrows its own live member list once per recipient. A narrowing
  // that wrote through would leave the strictest reader in the room silently
  // redacting everyone else's view — and the tests above would still pass, since
  // each asserts its own recipient.
  const r = room();
  const sub = conn("SUB");
  const pm = conn("PM");
  r.setSheetGrant(
    "SUB",
    makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c1"]), seesRoster: true }),
  );
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(sub, sheetPresence("r1", "c1"));
  r.join(pm, sheetPresence("r9", "c9", true));
  r.broadcastPresence();
  r.broadcastPresence();
  // The PM's own anchor survives two rounds of the subcontractor's redaction.
  const pmSees = rostersOf(pm).at(-1)!.members.find((m) => m.clientId === "PM");
  assert.deepEqual(pmSees?.presence.sheet, at("r9", "c9", true));
});

test("setPresence goes through the same narrowing — the 'on every move' site", () => {
  const r = room();
  const sub = conn("SUB");
  const pm = conn("PM");
  r.setSheetGrant(
    "SUB",
    makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["c1"]), seesRoster: true }),
  );
  r.setSheetGrant("PM", makeGrant({ role: "owner", rows: ALL, columns: ALL, seesRoster: true }));
  r.join(sub, sheetPresence("r1", "c1"));
  r.join(pm, sheetPresence("r1", "c1"));
  r.setPresence("PM", sheetPresence("r9", "c1", true));
  r.broadcastPresence();
  const seen = rostersOf(sub).at(-1)!.members.find((m) => m.clientId === "PM");
  assert.deepEqual(seen?.presence.sheet, at(null, null, false), "the PM moved out of sight");
});

// ---------------------------------------------------------------------------
// A5 — "sync the inputs, never the outputs", enforced here — §2.3
// ---------------------------------------------------------------------------

/** A room whose sheet declares `start` and `float` as the engine's. */
function a5Room(now = () => 1000): Room {
  const r = undeclaredRoom(now);
  r.setDerivedColumns(SHEET, ["start", "float"]);
  return r;
}

const writeAll = ownerWritingAll(["name", "start", "float", "dur"]);

test("the gate both REFUSES and ACCEPTS, or nothing below distinguishes them", () => {
  // The control. A5 is a claim about the DIFFERENCE between an authored column
  // and a derived one, so a gate that refused everything would pass most of what
  // follows while deleting the product.
  const r = a5Room();
  const res = r.applySheetOps("A", [row("r1"), cell("r1", "name", "Excavate"), cell("r1", "start", "2026-01-05")], writeAll);
  assert.deepEqual(
    res.accepted.map((o) => (o.kind === "cell" ? o.columnId : o.kind)),
    ["row", "name"],
  );
  assert.deepEqual(res.refused.map((x) => x.reason), [{ ok: false, reason: "derived-column" }]);
});

test("⚠ an OWNER writing EVERY column is still refused — the case no permission catches", () => {
  // This is why A5 needs its own gate. `readonly-column` covers a reader who was
  // not granted the column; it cannot cover the person who was granted all of
  // them. Nobody may write a computed date, however senior.
  const r = a5Room();
  const res = r.applySheetOps("A", [row("r1"), cell("r1", "float", 3)], writeAll);
  assert.equal(res.accepted.length, 1, "the row op only");
  assert.deepEqual(res.refused[0]?.reason, { ok: false, reason: "derived-column" });
});

test("⚠ a sheet nothing has declared for refuses every cell op — fail closed", () => {
  // §2.3's complaint was that A5 lived at the client "and nowhere else". A
  // permissive default would make a host that forgot the declaration
  // indistinguishable from a sheet with no formulas, which is that bug again with
  // a server-side spelling.
  const r = undeclaredRoom();
  const res = r.applySheetOps("A", [row("r1"), cell("r1", "name", "x")], writeAll);
  assert.deepEqual(
    res.accepted.map((o) => o.kind),
    ["row"],
    "row-shaped ops name no column, so A5 has nothing to refuse",
  );
  assert.deepEqual(res.refused[0]?.reason, { ok: false, reason: "columns-undeclared" });
  assert.equal(r.derivedColumnsOf(SHEET), null, "…and 'not declared' is distinct from 'declared none'");
});

test("declaring NONE accepts every column — the other side of the same distinction", () => {
  const r = undeclaredRoom();
  r.setDerivedColumns(SHEET, []);
  const res = r.applySheetOps("A", [row("r1"), cell("r1", "start", "x")], writeAll);
  assert.equal(res.refused.length, 0);
  assert.deepEqual([...r.derivedColumnsOf(SHEET)!], []);
});

test("⚠ PERMISSION is answered before A5, so a refusal cannot confirm a row", () => {
  // Running the derived gate first would answer "that column is the engine's"
  // about a cell whose row this reader may not see — a refusal that tells them
  // the row is there. §2.6 orders the row gate before the column gate for exactly
  // this reason, and A5 has to sit behind both.
  const r = a5Room();
  const sub = makeGrant({
    role: "editor",
    rows: some(["r1"]),
    columns: ALL,
    editableColumns: ["start"],
  });
  const res = r.applySheetOps("SUB", [cell("r9", "start", "x")], sub);
  assert.deepEqual(res.refused[0]?.reason, { ok: false, reason: "row" }, "not 'derived-column'");
});

test("⚠ a write refused by A5 does not advance the room's Lamport clock", () => {
  // Same rule the permission refusals already keep: a client whose op was refused
  // could otherwise send ts 9999999 and starve every legitimate write after it.
  const r = a5Room();
  r.applySheetOps("A", [row("r1")], writeAll);
  const before = r.snapshot().clock;
  r.applySheetOps("A", [cell("r1", "float", 1, 9_999_999)], writeAll);
  assert.equal(r.snapshot().clock, before, "the refused op did not advance the clock");
  // …and a later, honestly-stamped write to an authored column still wins.
  const res = r.applySheetOps("A", [cell("r1", "name", "after", 2)], writeAll);
  assert.equal(res.accepted.length, 1);
});

test("⚠ re-declaring REPLACES — a column that stops being a formula becomes writable", () => {
  // A set that could only grow would refuse writes to a column the user has just
  // converted back to plain data, and nothing would explain why.
  const r = a5Room();
  r.applySheetOps("A", [row("r1")], writeAll);
  assert.equal(r.applySheetOps("A", [cell("r1", "float", 1)], writeAll).refused.length, 1);
  r.setDerivedColumns(SHEET, ["start"]);
  assert.equal(r.applySheetOps("A", [cell("r1", "float", 1, 2)], writeAll).refused.length, 0);
});

test("⚠ §14.2 — the declared ids in a snapshot are narrowed to the reader's columns", () => {
  // The list looks like configuration rather than data, which is what makes it
  // easy to serve unfiltered — and a six-column view whose snapshot names twelve
  // ids has told its recipient that twelve columns exist and named six they will
  // never see.
  const r = a5Room();
  r.applySheetOps("A", [row("r1"), cell("r1", "name", "x")], writeAll);
  const sub = makeGrant({ role: "viewer", rows: ALL, columns: some(["name", "start"]) });
  assert.deepEqual(stateOf(r, sub).derivedColumnIds, ["start"], "'float' is not theirs to know about");
  assert.deepEqual(stateOf(r, OWNER).derivedColumnIds.sort(), ["float", "start"], "…the control");
});

test("⚠ persistence keeps the declaration, so a restarted room does not refuse everything", () => {
  // Without this a restart is a fail-closed OUTAGE rather than a fail-closed
  // permission: every cell op refused with `columns-undeclared` until somebody
  // notices the host has to re-declare.
  const r = a5Room();
  r.applySheetOps("A", [row("r1"), cell("r1", "name", "x")], writeAll);
  const persisted = r.persistedSnapshot();
  assert.deepEqual(persisted.sheet?.[SHEET]?.derivedColumnIds.sort(), ["float", "start"], "unfiltered, for storage");

  const fresh = undeclaredRoom();
  fresh.hydrate(persisted);
  assert.deepEqual([...fresh.derivedColumnsOf(SHEET)!].sort(), ["float", "start"]);
  const res = fresh.applySheetOps("A", [cell("r1", "name", "y", 5)], writeAll);
  assert.equal(res.refused.length, 0, "an authored column still writes after a restart");
  assert.equal(
    fresh.applySheetOps("A", [cell("r1", "start", "y", 6)], writeAll).refused.length,
    1,
    "…and a derived one is still refused",
  );
});

test("A5 is per SHEET — declaring for one does not declare for another", () => {
  const r = undeclaredRoom();
  r.setDerivedColumns(SHEET, ["start"]);
  const other: CellOp = { ...cell("r1", "name", "x"), sheetId: "sh2" };
  const res = r.applySheetOps("A", [other], writeAll);
  assert.deepEqual(res.refused[0]?.reason, { ok: false, reason: "columns-undeclared" });
});

// ---------------------------------------------------------------------------
// §13.4's history — amalgative_manage D16, which makes THIS side authoritative
// ---------------------------------------------------------------------------

/**
 * ⚠ **`OWNER` above reads everything and may write NOTHING** —
 * `editableColumns: []`. Every cell op below was refused as `readonly-column`
 * until this fixture existed, and the history was empty for a reason that had
 * nothing to do with history. The row-op tests passed throughout, which is exactly
 * what made it look like a recording bug.
 */
const WRITER: Grant = makeGrant({ role: "owner", rows: ALL, columns: ALL, editableColumns: ALL });

test("§13.4 — an accepted write is recorded with BOTH values", () => {
  const r = room(() => 5000);
  r.applySheetOps("A", [cell("r1", "c1", "first", 1)], WRITER);
  r.applySheetOps("A", [cell("r1", "c1", "second", 2)], WRITER);

  const h = r.sheetHistoryFor(OWNER);
  assert.equal(h.length, 2);
  // ⚠ The BEFORE value is the whole point — it exists only at the moment of the
  // write, and a client's diff is neither available here nor trustworthy.
  assert.equal(h[0]!.before, undefined, "the first write had nothing before it");
  assert.equal(h[0]!.after, "first");
  assert.equal(h[1]!.before, "first", "the second write did not capture what it replaced");
  assert.equal(h[1]!.after, "second");
  assert.equal(h[1]!.at, 5000, "the server stamps the time");
  assert.equal(h[1]!.author, "A");
});

test("⚠ a REFUSED write is not recorded — a history is not a log of attempts", () => {
  // A history showing attempts would tell every reader what their colleagues tried
  // to do and were not allowed to, which is a different artefact entirely.
  const r = room();
  const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL, editableColumns: [] });
  const out = r.applySheetOps("A", [cell("r1", "c1", "nope", 1)], viewer);
  assert.equal(out.accepted.length, 0, "control: the write was refused");
  assert.deepEqual(r.sheetHistoryFor(OWNER), []);
});

test("⚠ an op that LOSES its LWW race is not recorded either", () => {
  // `applySheetOne` returning false means nothing changed. Recording it would show
  // a change that never happened to the value anybody can read.
  const r = room();
  r.applySheetOps("A", [cell("r1", "c1", "winner", 5, "Z")], WRITER);
  r.applySheetOps("B", [cell("r1", "c1", "loser", 2, "A")], WRITER);
  const h = r.sheetHistoryFor(OWNER);
  assert.equal(h.length, 1, "a losing write was recorded");
  assert.equal(h[0]!.after, "winner");
});

test("⚠⚠ the id is DERIVED from the op, so recording it twice is idempotent", () => {
  // A counter would mint a new id per restart and duplicate every entry already on
  // disk. `(author, ts, entity)` is unique by construction — LWW requires a
  // distinct stamp per entity.
  const a = room();
  const b = room();
  // ⚠ **`b` has a DIFFERENT amount of prior history**, which is the whole point of
  // the probe: two empty rooms give a counter the same value, so the first draft of
  // this test passed with a counter and proved nothing. The same op must yield the
  // same id regardless of what came before it.
  b.applySheetOps("A", [cell("r9", "c9", "unrelated", 1, "bob")], WRITER);
  a.applySheetOps("A", [cell("r1", "c1", "x", 7, "ann")], WRITER);
  b.applySheetOps("A", [cell("r1", "c1", "x", 7, "ann")], WRITER);

  const fromA = a.sheetHistoryFor(OWNER).find((e) => e.rowId === "r1")!;
  const fromB = b.sheetHistoryFor(OWNER).find((e) => e.rowId === "r1")!;
  assert.equal(fromA.id, fromB.id);
});

test("⚠⚠ a reader NEVER sees the history of a row they cannot see", () => {
  // The probe: history is a second path to the same cell values, so a dynamic-view
  // recipient reading it would rebuild the programme an entry at a time.
  const r = room();
  r.applySheetOps("A", [cell("r1", "c1", "mine", 1), cell("r2", "c1", "theirs", 1)], WRITER);

  const limited = makeGrant({ role: "viewer", rows: some(["r1"]), columns: ALL, editableColumns: [] });
  const seen = r.sheetHistoryFor(limited);
  assert.deepEqual(seen.map((e) => e.rowId), ["r1"]);
  // Nothing of the other row survives, values included.
  assert.equal(JSON.stringify(seen).includes("theirs"), false, "a hidden row's VALUE reached the reader");
  assert.equal(JSON.stringify(seen).includes("r2"), false);
});

test("⚠⚠ a reader never sees the history of a COLUMN they cannot see", () => {
  const r = room();
  r.applySheetOps("A", [cell("r1", "c1", "open", 1), cell("r1", "c2", "secret", 1)], WRITER);
  const limited = makeGrant({ role: "viewer", rows: ALL, columns: some(["c1"]), editableColumns: [] });
  const seen = r.sheetHistoryFor(limited);
  assert.deepEqual(seen.map((e) => e.columnId), ["c1"]);
  assert.equal(JSON.stringify(seen).includes("secret"), false);
});

test("⚠ DENY_ALL sees no history at all", () => {
  const r = room();
  r.applySheetOps("A", [cell("r1", "c1", "x", 1)], WRITER);
  assert.deepEqual(r.sheetHistoryFor(DENY_ALL), []);
});

test("⚠ a row DELETE is recorded, and filtered on the row axis", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), row("r2", 1)], OWNER);
  const del: RowDeleteOp = { kind: "rowDelete", sheetId: SHEET, rowId: "r2", ts: 3, author: "A" };
  r.applySheetOps("A", [del], OWNER);

  assert.equal(r.sheetHistoryFor(OWNER).filter((e) => e.kind === "rowDelete").length, 1);
  // A reader without r2 does not learn it existed and is gone.
  const limited = makeGrant({ role: "viewer", rows: some(["r1"]), columns: ALL, editableColumns: [] });
  assert.equal(r.sheetHistoryFor(limited).some((e) => e.rowId === "r2"), false);
});

test("⚠ history is scoped by sheet when asked", () => {
  const r = room();
  r.setDerivedColumns("other", []);
  r.applySheetOps("A", [cell("r1", "c1", "here", 1)], WRITER);
  r.applySheetOps("A", [{ ...cell("r1", "c1", "elsewhere", 1), sheetId: "other" } as SheetOp], WRITER);
  assert.equal(r.sheetHistoryFor(OWNER, SHEET).length, 1);
  assert.equal(r.sheetHistoryFor(OWNER, "other").length, 1);
  assert.equal(r.sheetHistoryFor(OWNER).length, 2);
});
