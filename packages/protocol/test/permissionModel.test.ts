/**
 * The authored permission model, and the grant it resolves to — `amalgative_manage`
 * D15(i).
 *
 * ⚠ **This is the most security-sensitive resolution in the product**, so every test
 * here is written to fail in the direction that matters: the question is never "does
 * a member get in", it is "does anybody get in who should not". The default answer
 * to everything is nothing, and several tests exist only to prove that the default is
 * reached rather than jumped over.
 *
 * ⚠ The tie-break tests are the ones to read before changing `effectiveRole`. Both
 * ties are decisions Manage registered in its `spec.md` §21, and this file is the
 * only thing on this side of the boundary that pins them.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DENY_ALL,
  WorkspacePermissionsSchema,
  effectiveRole,
  emptyPermissions,
  filteredColumnIds,
  groupsOf,
  leastPrivileged,
  mayWrite,
  resolveGrant,
  serverRole,
  viewsFor,
  filterRows,
  matchingRowIds,
  viewIsShareable,
  type Assignment,
  type ManageRole,
  type WorkspacePermissions,
} from "../src/index.ts";

const PATH = { workspace: "wsp_1", project: "prj_1", sheet: "sht_1" };

const assign = (
  id: string,
  principal: { kind: "user" | "group"; id: string },
  role: ManageRole,
  scope: "workspace" | "project" | "sheet" = "workspace",
  objectId = "",
): Assignment => ({ id, principal, role, scope, objectId });

const model = (over: Partial<WorkspacePermissions> = {}): WorkspacePermissions =>
  WorkspacePermissionsSchema.parse({ workspaceId: "wsp_1", ...over });

// ---------------------------------------------------------------------------
// The default, which is nothing
// ---------------------------------------------------------------------------

test("⚠ an empty model grants NOBODY anything — no role, not a default one", () => {
  assert.equal(resolveGrant({ model: emptyPermissions("wsp_1"), path: PATH, reader: { id: "sam" } }), null);
  assert.equal(effectiveRole([], PATH, { id: "sam" }), null);
});

test("a reader nobody has named gets nothing, even in a busy workspace", () => {
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "ann" }, "owner")] });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } }), null);
});

test("⚠ an assignment at a scope the reader is NOT standing in is ignored", () => {
  // A sheet-scoped grant must not follow someone into a different sheet.
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "owner", "sheet", "sht_other")] });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } }), null);
  // The control: the same assignment on the sheet they ARE in does apply.
  const m2 = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "owner", "sheet", "sht_1")] });
  assert.equal(resolveGrant({ model: m2, path: PATH, reader: { id: "sam" } })?.role, "owner");
});

// ---------------------------------------------------------------------------
// §14.1 — scope precedence and the two ties
// ---------------------------------------------------------------------------

test("the more specific scope wins, in both directions", () => {
  const both = [
    assign("perm_1", { kind: "user", id: "sam" }, "viewer", "workspace"),
    assign("perm_2", { kind: "user", id: "sam" }, "owner", "sheet", "sht_1"),
  ];
  assert.equal(effectiveRole(both, PATH, { id: "sam" }), "owner");
  // ⚠ Reversed, so a pass cannot come from list order. It did once, for two direct
  // assignments at the same scope, and the same data granted different access
  // depending on how it happened to be stored.
  assert.equal(effectiveRole([...both].reverse(), PATH, { id: "sam" }), "owner");
});

test("⚠ a DIRECT assignment beats a group one at the same scope", () => {
  const m = model({
    groups: [{ id: "grp_subs", name: "Subcontractors", memberIds: ["sam"] }],
    assignments: [
      assign("perm_1", { kind: "group", id: "grp_subs" }, "owner"),
      assign("perm_2", { kind: "user", id: "sam" }, "viewer"),
    ],
  });
  const groups = groupsOf(m, "sam");
  assert.deepEqual(groups, ["grp_subs"]);
  assert.equal(effectiveRole(m.assignments, PATH, { id: "sam", groups }), "viewer");
  assert.equal(effectiveRole([...m.assignments].reverse(), PATH, { id: "sam", groups }), "viewer");
});

test("⚠ between two of the same kind, the LEAST privileged wins — groups AND direct", () => {
  const m = model({
    groups: [
      { id: "grp_site", name: "Site team", memberIds: ["sam"] },
      { id: "grp_subs", name: "Subcontractors", memberIds: ["sam"] },
    ],
    assignments: [
      assign("perm_1", { kind: "group", id: "grp_site" }, "editor"),
      assign("perm_2", { kind: "group", id: "grp_subs" }, "viewer"),
    ],
  });
  const groups = groupsOf(m, "sam");
  assert.equal(effectiveRole(m.assignments, PATH, { id: "sam", groups }), "viewer");
  assert.equal(effectiveRole([...m.assignments].reverse(), PATH, { id: "sam", groups }), "viewer");

  // Two DIRECT assignments at one scope — the case that used to resolve by list order.
  const direct = [
    assign("perm_3", { kind: "user", id: "sam" }, "owner"),
    assign("perm_4", { kind: "user", id: "sam" }, "commenter"),
  ];
  assert.equal(effectiveRole(direct, PATH, { id: "sam" }), "commenter");
  assert.equal(effectiveRole([...direct].reverse(), PATH, { id: "sam" }), "commenter");
});

test("leastPrivileged runs the role order, and the order is the safe direction", () => {
  assert.equal(leastPrivileged("owner", "viewer"), "viewer");
  assert.equal(leastPrivileged("editor", "admin"), "editor");
  assert.equal(leastPrivileged("editor", "editor"), "editor");
});

test("⚠ a group the reader is not in does not apply", () => {
  const m = model({
    groups: [{ id: "grp_subs", memberIds: ["ann"], name: "" }],
    assignments: [assign("perm_1", { kind: "group", id: "grp_subs" }, "owner")],
  });
  assert.deepEqual(groupsOf(m, "sam"), []);
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } }), null);
});

test("an empty objectId means every object at that scope", () => {
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "editor", "sheet", "")] });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } })?.role, "editor");
});

// ---------------------------------------------------------------------------
// Six roles down to four
// ---------------------------------------------------------------------------

test("⚠ Manage's six roles map DOWN onto the wire's four, and admin is not one of them", () => {
  assert.equal(serverRole("owner"), "owner");
  assert.equal(serverRole("admin"), "editor");
  assert.equal(serverRole("editorNoShare"), "editor");
  assert.equal(serverRole("editor"), "editor");
  assert.equal(serverRole("commenter"), "commenter");
  assert.equal(serverRole("viewer"), "viewer");
});

// ---------------------------------------------------------------------------
// The grant a member gets
// ---------------------------------------------------------------------------

test("a member sees the whole sheet, and may write every column when the role allows", () => {
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "editor")] });
  const grant = resolveGrant({ model: m, path: PATH, reader: { id: "sam" } })!;
  assert.equal(grant.rows.kind, "all");
  assert.equal(grant.columns.kind, "all");
  // ⚠ `all`, not a list — see `resolveGrant`. A list would need the sheet's columns,
  // which the server has never had.
  assert.equal(grant.editableColumns.kind, "all");
  assert.equal(mayWrite(grant, { rowId: "row_1", columnId: "col_name" }).ok, true);
});

test("⚠ a VIEWER who is a member sees everything and may write NOTHING", () => {
  // Two rules meeting: membership decides what is visible, the role decides what is
  // writable, and `makeGrant` drops editable columns a non-writing role was handed.
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "viewer")] });
  const grant = resolveGrant({ model: m, path: PATH, reader: { id: "sam" } })!;
  assert.equal(grant.columns.kind, "all");
  assert.deepEqual(grant.editableColumns, { kind: "some", ids: new Set() });
  assert.equal(mayWrite(grant, { rowId: "row_1", columnId: "col_name" }).ok, false);
});

test("⚠ a member sees the ROSTER, and that follows MEMBERSHIP rather than role", () => {
  // §14.2's fourth clause. A viewer who is a member sees the team; the dynamic-view
  // recipient below must not, and `seesRoster` is what tells them apart.
  const m = model({ assignments: [assign("perm_1", { kind: "user", id: "sam" }, "viewer")] });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } })!.seesRoster, true);
  assert.equal(DENY_ALL.seesRoster, false, "the default grant must not show a roster");
});

// ---------------------------------------------------------------------------
// §14.2 dynamic views — the rows a recipient gets (2026-07-30)
// ---------------------------------------------------------------------------

const TYPES: Record<string, string> = {
  col_contractor: "dropdown", // ⚠ Manage's single-select is `dropdown`, not `select`.
  col_name: "text",
  col_finish: "date",
  col_tags: "multiSelect",
};
const columnType = (id: string) => TYPES[id];

const SHEET = {
  rowIds: ["r1", "r2", "r3"],
  cells: [
    { rowId: "r1", columnId: "col_contractor", value: "Sam Ltd" },
    { rowId: "r2", columnId: "col_contractor", value: "Other Ltd" },
    { rowId: "r3", columnId: "col_contractor", value: "sam ltd" },
  ],
  columnType,
};

const view = (over: Record<string, unknown> = {}) => ({
  id: "dyn_1",
  name: "",
  rows: { combinator: "and" as const, conditions: [] as { columnId: string }[] },
  columnIds: [] as string[],
  editableColumnIds: [] as string[],
  principals: [{ kind: "user" as const, id: "sam" }],
  ...over,
});

test("⚠ a shared view is limited to the ops where formatCell is the IDENTITY", () => {
  // The restriction is what lets this be evaluated here at all — see SHAREABLE_OPS.
  const ok = viewIsShareable(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] } }),
    columnType,
  );
  assert.equal(ok.ok, true, ok.reasons.join("; "));

  // `contains` is where type-aware formatting starts to matter.
  const bad = viewIsShareable(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_name", op: "contains", value: "phase" }] } }),
    columnType,
  );
  assert.equal(bad.ok, false);
  assert.match(bad.reasons[0]!, /contains/);
});

test("⚠ a DATE or multiSelect column cannot be filtered on in a shared view", () => {
  const date = viewIsShareable(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_finish", op: "equals", value: "2026-01-05" }] } }),
    columnType,
  );
  assert.equal(date.ok, false, "a date column was accepted");
  // ⚠ multiSelect formats as `join(", ")`, so equality would mean "the whole list is
  // exactly this tag" — an author would read it as membership and be wrong.
  const multi = viewIsShareable(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_tags", op: "equals", value: "fitout" }] } }),
    columnType,
  );
  assert.equal(multi.ok, false, "a multiSelect column was accepted");
});

test("a filter naming a column that is not on the sheet is refused", () => {
  const check = viewIsShareable(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_gone", op: "equals", value: "x" }] } }),
    columnType,
  );
  assert.equal(check.ok, false);
  assert.match(check.reasons[0]!, /not on the sheet/);
});

test("⚠ matching is case-insensitive, exactly as the grid is", () => {
  const rows = matchingRowIds(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "SAM LTD" }] } }),
    SHEET.rowIds,
    SHEET.cells,
    columnType,
  );
  assert.deepEqual([...rows].sort(), ["r1", "r3"], "the grid lowercases both sides and so must this");
});

test("⚠ an UNSHAREABLE filter resolves to NO rows, never to all of them", () => {
  const rows = matchingRowIds(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_name", op: "contains", value: "a" }] } }),
    SHEET.rowIds,
    SHEET.cells,
    columnType,
  );
  assert.equal(rows.size, 0, "a filter nobody can evaluate granted rows");
});

test("⚠ ONE unshareable condition poisons the WHOLE view, `or` included", () => {
  // ⚠ **This is the test that earns the guard, and the obvious one does not.** An
  // `and` filter with an unevaluable condition yields nothing anyway — every row
  // fails it — so a version of this test using `and` passes whether the shareability
  // check exists or not. It did, and mutating the check away left it green.
  //
  // With `or`, the shareable half still matches: without the guard, rows matching
  // "contractor = Sam Ltd" would be granted from a view whose other half nobody can
  // evaluate — a partial reading of an author's intent, handed out as access.
  const rows = matchingRowIds(
    view({
      rows: {
        combinator: "or",
        conditions: [
          { columnId: "col_contractor", op: "equals", value: "Sam Ltd" },
          { columnId: "col_finish", op: "lessThan", value: "2026-03-01" },
        ],
      },
    }),
    SHEET.rowIds,
    SHEET.cells,
    columnType,
  );
  assert.equal(rows.size, 0, "half a filter granted rows");
});

test("no conditions means every row — an empty filter is not an empty grant", () => {
  assert.deepEqual([...matchingRowIds(view(), SHEET.rowIds, SHEET.cells, columnType)].sort(), ["r1", "r2", "r3"]);
});

test("isEmpty treats an absent cell and an empty string alike", () => {
  const rows = matchingRowIds(
    view({ rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "isEmpty" }] } }),
    ["r1", "r4"],
    SHEET.cells,
    columnType,
  );
  assert.deepEqual([...rows], ["r4"]);
});

test("⚠ a view recipient gets THEIR rows, the view's columns, and NO roster", () => {
  const m = model({
    dynamicViews: [
      view({
        rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] },
        columnIds: ["col_name", "col_contractor"],
        editableColumnIds: ["col_name"],
      }),
    ],
  });
  const grant = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET })!;
  assert.ok(grant, "a view granted nothing");
  assert.deepEqual([...(grant.rows as { ids: ReadonlySet<string> }).ids].sort(), ["r1", "r3"]);
  assert.deepEqual([...(grant.columns as { ids: ReadonlySet<string> }).ids].sort(), ["col_contractor", "col_name"]);
  assert.deepEqual([...(grant.editableColumns as { ids: ReadonlySet<string> }).ids], ["col_name"]);
  // §14.2's fourth clause: they never see each other.
  assert.equal(grant.seesRoster, false);
});

test("⚠ MEMBERSHIP wins over a view — a member never falls through to one", () => {
  // Otherwise holding a view could give a member LESS than their role, decided by
  // whichever check happened to run first.
  const m = model({
    assignments: [assign("perm_1", { kind: "user", id: "sam" }, "editor")],
    dynamicViews: [view({ columnIds: ["col_name"] })],
  });
  const grant = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET })!;
  assert.equal(grant.rows.kind, "all");
  assert.equal(grant.seesRoster, true);
});

test("⚠ NO SHEET means a view recipient still gets nothing", () => {
  const m = model({ dynamicViews: [view({ columnIds: ["col_name"] })] });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" } }), null);
});

test("⚠ a dynamic-view recipient used to be resolved to NOTHING — that changed 2026-07-30", () => {
  // ⚠ This test asserted `null` and was right to: there was no server-side evaluator,
  // so a view granted nobody anything and fail-closed was the only honest answer. It
  // is inverted rather than deleted, because a reversal that leaves no trace is one
  // somebody re-litigates. What made it possible is the restriction in SHAREABLE_OPS
  // — not a decision to trust more, but a decision to evaluate less.
  const m = model({
    dynamicViews: [
      {
        id: "dyn_1",
        name: "Groundworks",
        rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] },
        columnIds: ["col_name", "col_contractor"],
        editableColumnIds: [],
        principals: [{ kind: "user", id: "sam" }],
      },
    ],
  });
  assert.equal(viewsFor(m, { id: "sam" }).length, 1, "the fixture shares no view — it proves nothing");
  const grant = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET })!;
  assert.deepEqual([...(grant.rows as { ids: ReadonlySet<string> }).ids].sort(), ["r1", "r3"]);
  // ⚠ No editable columns on this view, so the role floor is `viewer` — a recipient
  // writes only where a view says so.
  assert.equal(grant.role, "viewer");
  assert.deepEqual(grant.editableColumns, { kind: "some", ids: new Set() });
});

test("a shared view is found through a GROUP as well as directly", () => {
  const m = model({
    groups: [{ id: "grp_subs", name: "", memberIds: ["sam"] }],
    dynamicViews: [
      { id: "dyn_1", name: "", rows: { combinator: "and", conditions: [] }, columnIds: [], editableColumnIds: [], principals: [{ kind: "group", id: "grp_subs" }] },
    ],
  });
  assert.equal(viewsFor(m, { id: "sam", groups: groupsOf(m, "sam") }).length, 1);
  assert.equal(viewsFor(m, { id: "ann" }).length, 0);
});

// ---------------------------------------------------------------------------
// D15(ii)'s input — which columns a filter names
// ---------------------------------------------------------------------------

test("⚠ filteredColumnIds reports the columns a filter NAMES, and nothing about values", () => {
  // Asymmetric staleness needs to know when a cell edit could move a row into or out
  // of somebody's set. An id list answers that and leaks nothing by existing — the
  // same discipline as A5's derived-column list.
  const view = {
    id: "dyn_1",
    name: "",
    rows: {
      combinator: "and" as const,
      conditions: [
        { columnId: "col_contractor", op: "equals", value: "Sam Ltd" },
        { columnId: "col_zone", op: "contains", value: "B" },
        { columnId: "col_contractor", op: "isNotEmpty" },
      ],
    },
    columnIds: [],
    editableColumnIds: [],
    principals: [],
  };
  assert.deepEqual([...filteredColumnIds(view)].sort(), ["col_contractor", "col_zone"]);
});

test("a filter with no conditions names no columns", () => {
  assert.equal(
    filteredColumnIds({ id: "dyn_1", name: "", rows: { combinator: "and", conditions: [] }, columnIds: [], editableColumnIds: [], principals: [] }).size,
    0,
  );
});

// ---------------------------------------------------------------------------
// The schema itself
// ---------------------------------------------------------------------------

test("⚠ a condition's op and value pass through, but its columnId is REQUIRED", () => {
  // The server has no business knowing what `between` means for a duration column —
  // `sheet.ts`'s cell-value discipline, applied to a filter. `columnId` is the one
  // field it genuinely uses, so that one is validated.
  const ok = WorkspacePermissionsSchema.safeParse({
    workspaceId: "wsp_1",
    dynamicViews: [
      {
        id: "dyn_1",
        rows: { conditions: [{ columnId: "col_x", op: "somethingFromANewerManage", value: { odd: true } }] },
      },
    ],
  });
  assert.equal(ok.success, true, ok.success ? "" : JSON.stringify(ok.error.issues));
  const bad = WorkspacePermissionsSchema.safeParse({
    workspaceId: "wsp_1",
    dynamicViews: [{ id: "dyn_1", rows: { conditions: [{ op: "equals", value: 1 }] } }],
  });
  assert.equal(bad.success, false, "a condition naming no column was accepted");
});

test("an unknown top-level key is refused rather than ignored", () => {
  const parsed = WorkspacePermissionsSchema.safeParse({ workspaceId: "wsp_1", assignmnets: [] });
  assert.equal(parsed.success, false, "a typo'd key was silently dropped");
});

test("⚠ an empty column list on a view exposes NOTHING, and the schema keeps it empty", () => {
  const m = model({
    dynamicViews: [{ id: "dyn_1", name: "", rows: { combinator: "and", conditions: [] }, columnIds: [], editableColumnIds: [], principals: [] }],
  });
  assert.deepEqual(m.dynamicViews[0]!.columnIds, []);
  // The control that this is not simply a schema that drops the field.
  const m2 = model({
    dynamicViews: [{ id: "dyn_2", name: "", rows: { combinator: "and", conditions: [] }, columnIds: ["col_name"], editableColumnIds: [], principals: [] }],
  });
  assert.deepEqual(m2.dynamicViews[0]!.columnIds, ["col_name"]);
});

test("the row filter still refuses everything under DENY_ALL — the seam is intact", () => {
  // `resolveGrant` returning null lands the caller on DENY_ALL, so what that grant
  // does is part of this module's contract even though it is defined next door.
  assert.deepEqual(filterRows([{ rowId: "row_1" }, { rowId: "row_2" }], DENY_ALL), []);
});

// ---------------------------------------------------------------------------
// §13.1's mention grants — amalgative_manage D17
// ---------------------------------------------------------------------------

const mention = (over: Record<string, unknown> = {}) => ({
  id: "perm_m1",
  principal: { kind: "user" as const, id: "sam" },
  sheetId: "sht_1",
  rowId: "r1",
  grantedBy: "pm",
  at: 1_800_000_000_000,
  ...over,
});

/** The granter: a real member who can see everything. */
const PM = assign("a_pm", { kind: "user", id: "pm" }, "editor");

test("§13.1 — a mention grants sight of THAT ROW, to somebody with no other access", () => {
  // A subcontractor with no membership and no view, mentioned into one row. If the
  // resolution refused this, the whole decision would be inert.
  const m = model({ assignments: [PM], mentionGrants: [mention()] });
  const g = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.ok(g, "a mention granted nothing at all");
  assert.equal(filterRows([{ rowId: "r1" }, { rowId: "r2" }], g!).length, 1);
  assert.equal(filterRows([{ rowId: "r2" }], g!).length, 0, "the mention granted more than its row");
});

test("⚠⚠ a grant whose GRANTER cannot see the row is REFUSED", () => {
  // §13.1: "mentioning does not let somebody grant what they do not have." Without
  // this, any commenter can mention anybody into any row — including rows they were
  // themselves filtered out of.
  const m = model({
    // `nobody` is not a member and holds no view: they can see nothing.
    assignments: [],
    mentionGrants: [mention({ grantedBy: "nobody" })],
  });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET }), null);
});

test("⚠⚠ a granter who can see SOME rows cannot grant one of the others", () => {
  // The sharper probe: the granter is real and has real access, just not to r2.
  const m = model({
    assignments: [],
    dynamicViews: [
      // `limited` sees only Sam Ltd's row (r1).
      view({
        id: "dyn_limited",
        principals: [{ kind: "user", id: "limited" }],
        rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] },
        columnIds: ["col_contractor"],
      }),
    ],
    mentionGrants: [mention({ id: "perm_ok", rowId: "r1", grantedBy: "limited" }), mention({ id: "perm_bad", rowId: "r2", grantedBy: "limited" })],
  });
  const g = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.ok(g);
  // r1 — the granter could see it. r2 — they could not.
  assert.equal(filterRows([{ rowId: "r1" }], g!).length, 1);
  assert.equal(filterRows([{ rowId: "r2" }], g!).length, 0, "a granter handed out a row they cannot see");
});

test("⚠⚠ a mention grant cannot be issued on the strength of ANOTHER mention grant", () => {
  // Privilege LAUNDERING: pm mentions mid into r1; mid then mentions sam into r1.
  // If a granter's own access counted mentions, access would bootstrap along a
  // chain nobody authorised — and the resolution could cycle.
  const m = model({
    assignments: [PM],
    mentionGrants: [
      mention({ id: "perm_1", principal: { kind: "user", id: "mid" }, rowId: "r1", grantedBy: "pm" }),
      mention({ id: "perm_2", principal: { kind: "user", id: "sam" }, rowId: "r1", grantedBy: "mid" }),
    ],
  });
  // `mid` DID get the row — the control, so the test below is not passing because
  // mentions are broken outright.
  const midGrant = resolveGrant({ model: m, path: PATH, reader: { id: "mid" }, sheet: SHEET });
  assert.equal(filterRows([{ rowId: "r1" }], midGrant!).length, 1);
  // ...and `sam` did NOT, because `mid`'s own access is a mention.
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET }), null);
});

test("⚠ two grants naming each other do not hang the resolution", () => {
  // The same guard, viewed as a termination argument.
  const m = model({
    assignments: [],
    mentionGrants: [
      mention({ id: "perm_a", principal: { kind: "user", id: "a" }, grantedBy: "b" }),
      mention({ id: "perm_b", principal: { kind: "user", id: "b" }, grantedBy: "a" }),
    ],
  });
  assert.equal(resolveGrant({ model: m, path: PATH, reader: { id: "a" }, sheet: SHEET }), null);
});

test("⚠ the COLUMNS are the granter's — a mention cannot widen a column set", () => {
  // "Visibility of that row" cannot mean more of it than the person offering it
  // can see, or mentioning becomes a way round the column filter too.
  const m = model({
    assignments: [],
    dynamicViews: [
      view({
        id: "dyn_one_col",
        principals: [{ kind: "user", id: "limited" }],
        rows: { combinator: "and", conditions: [] },
        columnIds: ["col_contractor"],
      }),
    ],
    mentionGrants: [mention({ grantedBy: "limited" })],
  });
  const g = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.ok(g);
  assert.equal(g!.columns.kind, "some");
  assert.deepEqual([...(g!.columns as { kind: "some"; ids: ReadonlySet<string> }).ids], ["col_contractor"]);
});

test("⚠ a mention adds to a view recipient's rows rather than replacing them", () => {
  const m = model({
    assignments: [PM],
    dynamicViews: [
      view({
        principals: [{ kind: "user", id: "sam" }],
        rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] },
        columnIds: ["col_contractor"],
      }),
    ],
    mentionGrants: [mention({ rowId: "r2", grantedBy: "pm" })],
  });
  const g = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.equal(filterRows([{ rowId: "r1" }, { rowId: "r2" }], g!).length, 2, "the view's own row was lost");
});

test("⚠ a MEMBER is unaffected — a mention never narrows somebody who has more", () => {
  const m = model({
    assignments: [PM, assign("a_sam", { kind: "user", id: "sam" }, "editor")],
    mentionGrants: [mention({ rowId: "r1", grantedBy: "pm" })],
  });
  const g = resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.equal(g!.rows.kind, "all", "a mention narrowed a member to one row");
});

test("⚠⚠ a mention on a shared scenario's THREAD grants nothing — the key never reaches a grant (Sequence 0.6.6)", () => {
  // A scenario's conversation rides the comment's `rowId` as `scenario:<id>[:<task>]`. A grant of
  // "sight of row `scenario:scn_1`" would put that key in a narrowed reader's allow-list. The granter
  // here is a full member, so the granter check alone would have honoured it.
  const m = model({
    assignments: [PM],
    mentionGrants: [
      mention({ id: "perm_scn", rowId: "scenario:scn_1" }),
      mention({ id: "perm_task", rowId: "scenario:scn_1:r2" }),
    ],
  });
  assert.equal(
    resolveGrant({ model: m, path: PATH, reader: { id: "sam" }, sheet: SHEET }),
    null,
    "a mention on a scenario thread was somebody's access",
  );
  // The control: beside an ordinary mention, the ordinary row is granted and the thread key is not.
  const withRow = model({
    assignments: [PM],
    mentionGrants: [mention({ id: "perm_row", rowId: "r1" }), mention({ id: "perm_scn", rowId: "scenario:scn_1" })],
  });
  const g = resolveGrant({ model: withRow, path: PATH, reader: { id: "sam" }, sheet: SHEET });
  assert.ok(g, "the ordinary mention was lost too");
  assert.equal(filterRows([{ rowId: "r1" }], g!).length, 1);
  assert.equal(filterRows([{ rowId: "scenario:scn_1" }], g!).length, 0, "the thread key was granted");
});

test("⚠ a model with no mentionGrants field at all still resolves", () => {
  // An older model, written before D17. The field is defaulted, so this must not
  // become a crash on the join path.
  const m = WorkspacePermissionsSchema.parse({ workspaceId: "wsp_1", assignments: [PM] });
  assert.ok(resolveGrant({ model: m, path: PATH, reader: { id: "pm" }, sheet: SHEET }));
});
