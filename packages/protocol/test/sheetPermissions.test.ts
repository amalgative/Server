import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL,
  DENY_ALL,
  filterCells,
  filterOp,
  filterOps,
  filterRoster,
  filterRows,
  makeGrant,
  mayWrite,
  mayCommentWrite,
  narrowComments,
  narrowSheetPresence,
  roleCanWrite,
  some,
  type Grant,
} from "../src/sheetPermissions.ts";
import type { SheetPresence } from "../src/sheet.ts";

/** The worked example from spec.md §14.2, as a fixture. */
const subcontractor: Grant = makeGrant({
  role: "editor",
  rows: some(["r1", "r2"]),
  columns: some(["name", "start", "finish", "pct"]),
  editableColumns: ["pct"],
});

const cells = [
  { rowId: "r1", columnId: "name", value: "Excavate" },
  { rowId: "r1", columnId: "cost", value: 40_000 },
  { rowId: "r9", columnId: "name", value: "Client contingency" },
  { rowId: "r9", columnId: "cost", value: 250_000 },
  { rowId: "r2", columnId: "pct", value: 50 },
];

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

test("§14.2 — a reader gets exactly their rows AND their columns", () => {
  const seen = filterCells(cells, subcontractor);
  assert.deepEqual(
    seen.map((c) => `${c.rowId}.${c.columnId}`),
    ["r1.name", "r2.pct"],
  );
});

test("⚠ a visible COLUMN on an invisible ROW is still withheld", () => {
  // The axis order that matters: `name` is granted, and r9 is not, so the
  // client contingency's name must not arrive on the strength of the column.
  const seen = filterCells(cells, subcontractor);
  assert.equal(seen.some((c) => c.rowId === "r9"), false);
  assert.equal(seen.some((c) => String(c.value).includes("contingency")), false);
});

test("⚠ an invisible COLUMN on a visible row is withheld too", () => {
  // r1 is visible; its cost is not. This is the direction people remember, and
  // the one above is the direction they forget.
  assert.equal(filterCells(cells, subcontractor).some((c) => c.columnId === "cost"), false);
});

test("`all` means all, so an unrestricted reader is not filtered", () => {
  // The control: the mechanism costs nothing when nobody is restricted.
  const owner = makeGrant({ role: "owner", rows: ALL, columns: ALL, editableColumns: ["pct"] });
  assert.equal(filterCells(cells, owner).length, cells.length);
  assert.equal(filterRows([{ rowId: "r9" }], owner).length, 1);
});

test("⚠ DENY_ALL yields nothing — the safe default for an unresolved reader", () => {
  assert.equal(filterCells(cells, DENY_ALL).length, 0);
  assert.equal(filterRows([{ rowId: "r1" }], DENY_ALL).length, 0);
});

test("⚠ an op for a cell a reader may not see is withheld WHOLE, not blanked", () => {
  // A stripped op still says "a cell you cannot see just changed", and over a
  // working day that is a map of the rows that exist.
  assert.equal(filterOp({ rowId: "r9", columnId: "name" }, subcontractor), null);
  assert.equal(filterOp({ rowId: "r1", columnId: "cost" }, subcontractor), null);
  assert.deepEqual(filterOp({ rowId: "r1", columnId: "name" }, subcontractor), {
    rowId: "r1",
    columnId: "name",
  });
});

test("⚠ ops and the snapshot are filtered by the SAME rule", () => {
  // The one rule this module exists to keep. If they ever disagree, a reader
  // assembles from ops alone a row they were never sent.
  const fromSnapshot = new Set(filterCells(cells, subcontractor).map((c) => `${c.rowId}.${c.columnId}`));
  const fromOps = new Set(
    filterOps(cells.map(({ rowId, columnId }) => ({ rowId, columnId })), subcontractor).map(
      (o) => `${o.rowId}.${o.columnId}`,
    ),
  );
  assert.deepEqual([...fromOps].sort(), [...fromSnapshot].sort());
});

// ---------------------------------------------------------------------------
// Presence — §2.6's stated design consequence
// ---------------------------------------------------------------------------

const at = (rowId: string | null, columnId: string | null, editing = false): SheetPresence => ({
  sheetId: "sheet1",
  rowId,
  columnId,
  editing,
});

/** A subcontractor with real membership, so the roster axis is not in the way. */
const member: Grant = makeGrant({
  role: "editor",
  rows: some(["r1", "r2"]),
  columns: some(["name", "start", "finish", "pct"]),
  editableColumns: ["pct"],
  seesRoster: true,
});

test("the fixtures differ on BOTH axes, or nothing below distinguishes them", () => {
  // The control. Every claim here is "this was narrowed and that was not", which
  // is worth nothing from a grant that allows or refuses everything.
  assert.deepEqual(narrowSheetPresence(at("r1", "name"), member), at("r1", "name"));
  assert.notDeepEqual(narrowSheetPresence(at("r9", "name"), member), at("r9", "name"));
  assert.notDeepEqual(narrowSheetPresence(at("r1", "cost"), member), at("r1", "cost"));
});

test("⚠ an anchor on an invisible ROW loses its whole position, column included", () => {
  // "A reader must not learn that rows exist by watching someone else's cursor
  // move through them." Keeping the column would say "somebody is on the Cost
  // column of a row you cannot see" — the same leak with an extra step.
  assert.deepEqual(narrowSheetPresence(at("r9", "cost", true), member), at(null, null, false));
});

test("⚠ an anchor on an invisible COLUMN keeps the row and loses the column", () => {
  // §14.2 exposes six columns of twelve and promises the recipient is never told
  // what to ignore. Reporting activity in the other six tells them.
  assert.deepEqual(narrowSheetPresence(at("r1", "cost"), member), at("r1", null));
});

test("⚠ `editing` is withheld with whatever was withheld", () => {
  // "Somebody is typing on this row, in no cell you can see" maps the hidden
  // columns as reliably as showing them would.
  assert.equal(narrowSheetPresence(at("r1", "cost", true), member).editing, false);
  assert.equal(narrowSheetPresence(at("r9", "name", true), member).editing, false);
  assert.equal(narrowSheetPresence(at("r1", "pct", true), member).editing, true, "…the control");
});

test("⚠ every narrowed result is a shape the reader sees for innocent reasons", () => {
  // §13.3's indistinguishability claim. A withheld column must equal a whole-row
  // selection, and a withheld row must equal somebody who clicked away from the
  // grid — or the narrowing announces itself, and "that person is somewhere you
  // may not look" is the one fact §14.2 exists not to state.
  assert.deepEqual(narrowSheetPresence(at("r1", "cost", true), member), at("r1", null));
  assert.deepEqual(narrowSheetPresence(at("r9", "cost", true), member), at(null, null));
});

test("a whole-column selection on a visible column survives", () => {
  // rowId null is not a row the reader may not see; it is no row at all.
  assert.deepEqual(narrowSheetPresence(at(null, "pct"), member), at(null, "pct"));
});

// ---------------------------------------------------------------------------
// The roster axis — §14.2's "…or each other"
// ---------------------------------------------------------------------------

const roster = [
  { clientId: "me", presence: { name: "Me", color: "#f00", sheet: at("r1", "pct") } },
  { clientId: "other", presence: { name: "Rival Groundworks", color: "#0f0", sheet: at("r1", "name") } },
  { clientId: "pm", presence: { name: "The PM", color: "#00f" } },
];

test("⚠ §14.2 — a grant without `seesRoster` is shown NOBODY but itself", () => {
  // "The recipient never sees the sheet, the other rows, the hidden columns, or
  // each other." This axis leaks no cell and every rival's NAME, and no cell
  // filter can catch it — there is nothing in a name to narrow.
  const view = makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["pct"]) });
  const seen = filterRoster(roster, view, "me");
  assert.deepEqual(
    seen.map((m) => m.clientId),
    ["me"],
  );
});

test("⚠ a reader is always in their OWN roster — alone, never gone", () => {
  // Zero entries reads as "not connected" to any client that counts the room.
  // DENY_ALL must degrade to a true statement about what this reader may know.
  assert.deepEqual(
    filterRoster(roster, DENY_ALL, "me").map((m) => m.clientId),
    ["me"],
  );
});

test("real membership sees the team — the control for the two refusals above", () => {
  assert.deepEqual(
    filterRoster(roster, member, "me").map((m) => m.clientId),
    ["me", "other", "pm"],
  );
});

test("⚠ `seesRoster` is not derivable from `role`, so it defaults to false", () => {
  // A `viewer` who is a MEMBER of the sheet legitimately sees the team; a
  // `viewer` holding a dynamic view must not. Same role, opposite answer — the
  // difference is how the grant was issued, and a missing answer must be "no".
  assert.equal(makeGrant({ role: "viewer", rows: ALL, columns: ALL }).seesRoster, false);
  assert.equal(makeGrant({ role: "owner", rows: ALL, columns: ALL }).seesRoster, false);
  assert.equal(DENY_ALL.seesRoster, false);
});

test("⚠ a reader's OWN anchor is never narrowed", () => {
  // It is their own cursor; they authored it. Narrowing it would make a person's
  // caret jump on their own screen and protects nobody from anything.
  const onAHiddenColumn = [{ clientId: "me", presence: { sheet: at("r1", "cost", true) } }];
  const seen = filterRoster(onAHiddenColumn, member, "me");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.presence.sheet, at("r1", "cost", true));
});

test("others' anchors ARE narrowed inside the roster, and non-sheet members pass", () => {
  const seen = filterRoster(roster, member, "me");
  const byId = new Map(seen.map((m) => [m.clientId, m]));
  assert.deepEqual(byId.get("other")?.presence.sheet, at("r1", "name"), "a visible column stays");
  assert.equal(byId.get("pm")?.presence.sheet, undefined, "an editor client has no sheet anchor");
});

test("⚠ narrowing a roster does not mutate the room's own copy", () => {
  // The room hands `filterRoster` its live member list once per recipient. A
  // narrowing that wrote through would leave the SECOND reader looking at the
  // first reader's redactions — and the strictest reader would silently redact
  // the sheet for everyone.
  const live = [{ clientId: "other", presence: { sheet: at("r1", "cost", true) } }];
  filterRoster(live, member, "me");
  assert.deepEqual(live[0]!.presence.sheet, at("r1", "cost", true));
});

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

test("a write needs the role, the row, the column, AND the column to be editable", () => {
  assert.deepEqual(mayWrite(subcontractor, { rowId: "r1", columnId: "pct" }), { ok: true });
  assert.deepEqual(mayWrite(subcontractor, { rowId: "r1", columnId: "name" }), {
    ok: false,
    reason: "readonly-column",
  });
});

test("⚠ a write to an INVISIBLE row is refused even in an editable column", () => {
  // Otherwise a view granting "% Complete" would let someone write it on all
  // four hundred rows, having been shown twelve.
  assert.deepEqual(mayWrite(subcontractor, { rowId: "r9", columnId: "pct" }), {
    ok: false,
    reason: "row",
  });
});

test("⚠ the refusal reason cannot confirm a row exists", () => {
  // The row gate is checked before the column one, so an invisible row always
  // refuses with "row" — never with "that column is read-only", which would tell
  // the reader the row is there.
  const r = mayWrite(subcontractor, { rowId: "r9", columnId: "name" });
  assert.deepEqual(r, { ok: false, reason: "row" });
});

test("read-only roles cannot write, whatever their grant says", () => {
  for (const role of ["viewer", "commenter"] as const) {
    assert.equal(roleCanWrite(role), false);
    const g = makeGrant({ role, rows: ALL, columns: ALL, editableColumns: ["pct"] });
    assert.deepEqual(
      g.editableColumns,
      { kind: "some", ids: new Set() },
      "a read-only role keeps no editable columns",
    );
    assert.deepEqual(mayWrite(g, { rowId: "r1", columnId: "pct" }), { ok: false, reason: "role" });
  }
});

test("⚠ an editable column that is not VISIBLE is dropped when the grant is built", () => {
  // Manage's panel warns the author about this; the server must not act on it,
  // or a view could grant writes to a column the reader was never shown.
  const g = makeGrant({
    role: "editor",
    rows: ALL,
    columns: some(["name"]),
    editableColumns: ["name", "cost"],
  });
  assert.deepEqual(g.editableColumns, { kind: "some", ids: new Set(["name"]) });
  assert.deepEqual(mayWrite(g, { rowId: "r1", columnId: "cost" }), { ok: false, reason: "column" });
});

test("an empty column allow-list exposes nothing, matching Manage's model", () => {
  const g = makeGrant({ role: "editor", rows: ALL, columns: some([]), editableColumns: [] });
  assert.equal(filterCells(cells, g).length, 0);
});

// ---------------------------------------------------------------------------
// `editableColumns` as an Allow — 2026-07-30
// ---------------------------------------------------------------------------

test("⚠ 'editable: everything' means every column the reader can SEE, not every column", () => {
  // The rule that keeps the field safe to read on its own. `mayWrite` checks
  // visibility first anyway, so this is belt and braces — but a grant saying
  // `editable: all` beside `columns: some(["name"])` is a sentence that over-states,
  // and anything reading one field without the other would act on it.
  const g = makeGrant({ role: "editor", rows: ALL, columns: some(["name"]), editableColumns: ALL });
  assert.deepEqual(g.editableColumns, { kind: "some", ids: new Set(["name"]) });
  assert.deepEqual(mayWrite(g, { rowId: "r1", columnId: "cost" }), { ok: false, reason: "column" });
  assert.equal(mayWrite(g, { rowId: "r1", columnId: "name" }).ok, true);
});

test("'editable: everything' stays `all` when the columns are all — the member case", () => {
  // What `resolveGrant` issues for a member with an editor role, and the reason the
  // field became an Allow: the server has never known the sheet's columns, so there
  // is no list to collapse to here.
  const g = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL });
  assert.equal(g.editableColumns.kind, "all");
  assert.equal(mayWrite(g, { rowId: "r1", columnId: "a-column-nobody-declared" }).ok, true);
});

test("⚠ a read-only role gets nothing even from 'editable: everything'", () => {
  for (const role of ["viewer", "commenter"] as const) {
    const g = makeGrant({ role, rows: ALL, columns: ALL, editableColumns: ALL });
    assert.deepEqual(g.editableColumns, { kind: "some", ids: new Set() });
    assert.deepEqual(mayWrite(g, { rowId: "r1", columnId: "name" }), { ok: false, reason: "role" });
  }
});

test("an id list still behaves exactly as it did — views are unaffected", () => {
  // The control for the change. A dynamic view keeps passing ids, and nothing about
  // what it produces may move.
  const g = makeGrant({ role: "editor", rows: ALL, columns: some(["name", "pct"]), editableColumns: ["pct"] });
  assert.deepEqual(g.editableColumns, { kind: "some", ids: new Set(["pct"]) });
  assert.deepEqual(mayWrite(g, { rowId: "r1", columnId: "name" }), { ok: false, reason: "readonly-column" });
  assert.equal(mayWrite(g, { rowId: "r1", columnId: "pct" }).ok, true);
});

test("⚠ DENY_ALL grants no writes, and says so as an empty allow-list", () => {
  assert.deepEqual(DENY_ALL.editableColumns, { kind: "some", ids: new Set() });
  assert.deepEqual(mayWrite(DENY_ALL, { rowId: "r1", columnId: "name" }), { ok: false, reason: "role" });
});

// ---------------------------------------------------------------------------
// §13.1's comments — `amalgative_manage` D18.
// ---------------------------------------------------------------------------

test("⚠⚠ narrowComments FAILS CLOSED on an unknown row", () => {
  // `undefined` means "the row could not be determined", and it is one keystroke
  // from `null`, which means "belongs to no row". Collapsing them turns every
  // unattributable comment into a sheet-level one everybody sees — which is exactly
  // a comment on a row the reader was never allowed to know exists.
  //
  // ⚠ This branch is currently unreachable from `Room` (an op on an unknown comment
  // is refused before it can be broadcast) and it is NOT dead: a room rehydrated
  // from storage has an empty comment-to-row map, so every non-post op is unknown
  // until that is rebuilt. Withholding is the safe answer there.
  const grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL });
  const ops = [{ id: "known" }, { id: "unknown" }, { id: "sheet" }];
  const rowOf = (o: { id: string }) =>
    o.id === "known" ? "r1" : o.id === "sheet" ? null : undefined;

  assert.deepEqual(
    narrowComments(ops, rowOf, grant).map((o) => o.id),
    ["known", "sheet"],
    "an op whose row is unknown was disclosed",
  );
});

test("⚠ narrowComments withholds a comment on a row outside the grant", () => {
  const grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL });
  const ops = [{ rowId: "r1" }, { rowId: "r9" }];
  assert.deepEqual(
    narrowComments(ops, (o) => o.rowId, grant).map((o) => o.rowId),
    ["r1"],
  );
});

test("⚠ mayCommentWrite gates on the ROW only — never on a column", () => {
  // A comment belongs to a row, not a cell. Routing it through `mayWrite` would
  // demand a column id and refuse on `readonly-column`, and a read-only COLUMN says
  // nothing about whether somebody may discuss the row.
  const readOnlyCols = makeGrant({
    role: "editor",
    rows: some(["r1"]),
    columns: ALL,
    editableColumns: some([]),
  });
  assert.deepEqual(mayCommentWrite(readOnlyCols, "r1"), { ok: true });
  assert.deepEqual(mayCommentWrite(readOnlyCols, "r9"), { ok: false, reason: "row" });
  assert.deepEqual(mayCommentWrite(readOnlyCols, undefined), { ok: false, reason: "row" });
  assert.deepEqual(mayCommentWrite(readOnlyCols, null), { ok: true }, "the sheet thread");
  const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL });
  assert.deepEqual(mayCommentWrite(viewer, "r1"), { ok: false, reason: "role" });
});
