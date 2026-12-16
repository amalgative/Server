/**
 * The permission model a workspace AUTHORS — `amalgative_manage` D15(i), resolved
 * 2026-07-30 by the user: a per-workspace store in this repo, read by each app's
 * `authorize`.
 *
 * `sheetPermissions.ts` is what a reader may SEE once a grant exists. This is where
 * the grant comes from. Until now nothing stored the model server-side at all, so no
 * shipping app could issue one and every real connection resolved to `DENY_ALL` —
 * which made the whole of Manage's `src/sync/` unreachable in production.
 *
 * ## Vendored — KEEP IN SYNC WITH MANAGE
 *
 * Source of truth is `amalgative_manage/src/model/permissions.ts`. Manage AUTHORS
 * these rules; this repo RESOLVES them. Same discipline as `markup.ts` and
 * `sheet.ts`: validate the invariants, bump `PERMISSION_MODEL_SCHEMA_VERSION` when a
 * change would make an old and a new client disagree about what a rule MEANS.
 *
 * ⚠ **`effectiveRole` is duplicated here and MUST NOT DRIFT**, in the same way and
 * for the same reason as `beats` in `sync-core`. Manage needs it client-side to
 * explain an effective role in its panel (§14.1 requires a losing grant to be shown
 * as having lost); this repo needs it because invariant 6 puts enforcement server-
 * side. If the two disagree, the panel tells someone they have access the server
 * refuses — or worse, the reverse. Both tie-breaks below are decisions Manage
 * registered in its `spec.md` §21, not conventions: **a direct assignment beats a
 * group one**, and **between two of the same kind the LEAST privileged wins**.
 *
 * ## ⚠ What this module deliberately does NOT do
 *
 * **It does not evaluate a dynamic view's row filter**, so it cannot yet issue a
 * grant to a dynamic-view recipient — `resolveGrant` returns `null` for one, which
 * every caller turns into `DENY_ALL`. That is fail-closed, and it is the honest
 * state: matching rows means comparing cell values the way Manage's grid does
 * (`arrange.ts`'s `matchesCondition`, over `formatCell`'s per-column-type text), and
 * an evaluator that agreed with Manage on eight conditions and disagreed on the
 * ninth would hand a subcontractor a row nobody granted them. That is a vendoring
 * job with its own tests, not an inference to make here.
 *
 * ⚠ **What it DOES read from a filter is which COLUMNS it names, never what it
 * means** (`filteredColumnIds`). That is D15(ii)'s requirement — asymmetric
 * staleness needs to know when a cell edit could move a row into or out of somebody's
 * set — and it is the same shape and discipline as A5's derived-column list: an id
 * list, not a type system, leaking nothing about cell values by existing.
 */

import { z } from "zod";
import {
  ALL,
  makeGrant,
  some,
  type Grant,
  type WireRole,
  allows,
  isScenarioThread,
} from "./sheetPermissions.ts";

/** Bump the MAJOR when the meaning of an authored rule changes incompatibly. */
/**
 * ⚠ **MINOR bump for D17's mention grants**, not a major: the field is defaulted, so
 * an older model parses unchanged and an older server simply resolves without them.
 * A major is for when old and new disagree about what a model MEANS.
 */
export const PERMISSION_MODEL_SCHEMA_VERSION = "1.1.0";

/**
 * Manage's SIX roles — the authored vocabulary, not the wire's four.
 *
 * ⚠ Ordered most privileged first, and the order is load-bearing: `leastPrivileged`
 * is an index comparison, and so is the tie-break that depends on it.
 */
export const MANAGE_ROLES = ["owner", "admin", "editor", "editorNoShare", "commenter", "viewer"] as const;
export type ManageRole = (typeof MANAGE_ROLES)[number];
export const ManageRoleSchema = z.enum(MANAGE_ROLES);

/**
 * §14.1's scopes, **least specific first**. The more specific wins.
 *
 * ⚠ Order is the semantics here too. Reordering this list silently changes which
 * assignment wins for every reader in the product.
 */
export const SCOPES = ["workspace", "project", "sheet", "report", "dashboard", "view"] as const;
export type Scope = (typeof SCOPES)[number];

export const PrincipalSchema = z
  .object({ kind: z.enum(["user", "group"]), id: z.string().min(1) })
  .strict();
export type Principal = z.infer<typeof PrincipalSchema>;

export const AssignmentSchema = z
  .object({
    id: z.string().min(1),
    principal: PrincipalSchema,
    role: ManageRoleSchema,
    scope: z.enum(SCOPES),
    /** Which object at that scope. Empty means "every object at this scope". */
    objectId: z.string().default(""),
  })
  .strict();
export type Assignment = z.infer<typeof AssignmentSchema>;

/** A named set of people. Manage authors it; membership is resolved here. */
export const GroupSchema = z
  .object({ id: z.string().min(1), name: z.string().default(""), memberIds: z.array(z.string()).default([]) })
  .strict();
export type Group = z.infer<typeof GroupSchema>;

/**
 * A dynamic view's row filter, **structurally validated and never interpreted**.
 *
 * ⚠ `op` and `value` are `passthrough`-shaped on purpose: this repo has no business
 * knowing what `between` means for a duration column, and a server that parsed
 * condition values would need a deploy every time a column type gained a shape —
 * `sheet.ts`'s cell-value discipline, applied to a filter. What IS validated is
 * `columnId`, because that is the one field the server genuinely uses (see
 * `filteredColumnIds`).
 */
export const FilterConditionSchema = z
  .object({ columnId: z.string().min(1) })
  .passthrough();

export const ViewFilterSchema = z
  .object({
    combinator: z.enum(["and", "or"]).default("and"),
    conditions: z.array(FilterConditionSchema).default([]),
  })
  .strict();
export type ViewFilter = z.infer<typeof ViewFilterSchema>;

export const DynamicViewSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().default(""),
    /** Which rows the recipient sees. No conditions means every row. */
    rows: ViewFilterSchema.default({ combinator: "and", conditions: [] }),
    /** ⚠ Column ids exposed. EMPTY MEANS NONE — the opposite default is the classic bug. */
    columnIds: z.array(z.string()).default([]),
    editableColumnIds: z.array(z.string()).default([]),
    principals: z.array(PrincipalSchema).default([]),
  })
  .strict();
export type DynamicView = z.infer<typeof DynamicViewSchema>;

/** Everything one workspace has authored. The unit this repo stores and loads. */
/**
 * §13.1's mention grant — `amalgative_manage` `plan.md` D17. **The sixth thing this
 * repo vendors from Manage's permission model.**
 *
 * "@mentions … grant the mentioned person visibility of **that row**. The grant is
 * for that row only, never the sheet."
 *
 * ⚠⚠ **§14.1's scopes have NO row level**, so this is not an assignment at a finer
 * scope. It is its own object, and `resolveGrant` folds it into the same
 * `Grant.rows` allow-list a dynamic view produces — **one filtering path, not two**.
 */
export const MentionGrantSchema = z
  .object({
    id: z.string().min(1),
    principal: PrincipalSchema,
    sheetId: z.string().min(1),
    /** ⚠ ONE row. A list would quietly become a way to grant a sheet. */
    rowId: z.string().min(1),
    /**
     * ⚠⚠ **Who mentioned them, and it is LOAD-BEARING.** §13.1: "mentioning does not
     * let somebody grant what they do not have." A client cannot enforce that
     * (invariant 6), so the granter travels with the grant and this side refuses one
     * whose granter could not see the row themselves.
     */
    grantedBy: z.string().min(1),
    at: z.number().int().nonnegative(),
    commentId: z.string().optional(),
  })
  .strict();
export type MentionGrant = z.infer<typeof MentionGrantSchema>;

export const WorkspacePermissionsSchema = z
  .object({
    schemaVersion: z.string().default(PERMISSION_MODEL_SCHEMA_VERSION),
    workspaceId: z.string().min(1),
    assignments: z.array(AssignmentSchema).default([]),
    groups: z.array(GroupSchema).default([]),
    dynamicViews: z.array(DynamicViewSchema).default([]),
    /** §13.1's mention grants (D17). ⚠ Defaulted, so an older model still parses. */
    mentionGrants: z.array(MentionGrantSchema).default([]),
  })
  .strict();
export type WorkspacePermissions = z.infer<typeof WorkspacePermissionsSchema>;

/** An empty model. ⚠ Grants nobody anything — that is the point of having one. */
export function emptyPermissions(workspaceId: string): WorkspacePermissions {
  return WorkspacePermissionsSchema.parse({ workspaceId });
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/** Where a reader is standing: the object id at each scope. */
export type ScopePath = Partial<Record<Scope, string>>;

/** The less privileged of two roles — the tie-break, and the safe direction. */
export function leastPrivileged(a: ManageRole, b: ManageRole): ManageRole {
  return MANAGE_ROLES.indexOf(a) >= MANAGE_ROLES.indexOf(b) ? a : b;
}

/**
 * Manage's six roles down-mapped to the wire's four.
 *
 * ⚠ **Down, never up.** `admin` becomes `editor` because a sync room has no admin,
 * and `editorNoShare` becomes `editor` because "cannot invite" is enforced by
 * whatever issues invitations. Re-deriving the six from the four here would put a
 * permission in the one place invariant 6 says it must not live.
 */
export function serverRole(role: ManageRole): WireRole {
  switch (role) {
    case "owner":
      return "owner";
    case "admin":
    case "editor":
    case "editorNoShare":
      return "editor";
    case "commenter":
      return "commenter";
    case "viewer":
      return "viewer";
  }
}

/** Which groups this reader belongs to, per the authored model. */
export function groupsOf(model: WorkspacePermissions, userId: string): string[] {
  return model.groups.filter((g) => g.memberIds.includes(userId)).map((g) => g.id);
}

/**
 * The role a principal has at a place — §14.1, with both ties decided.
 *
 * ⚠ **Duplicated from Manage and must not drift.** See the header. The two ties are
 * decisions, registered in Manage's `spec.md` §21:
 *
 * 1. **A direct user assignment beats a group one at the same scope.** A user is
 *    more specific than a group they happen to be in — the principle §14.1 already
 *    states for scopes.
 * 2. **Between two of the same kind at the same scope, the LEAST privileged wins.**
 *    ⚠ Including two DIRECT assignments: covering only groups left those resolving
 *    by LIST ORDER, so the same data granted different access depending on how it
 *    was stored. Over-permission is the failure nobody notices until it has leaked.
 *
 * Returns `null` when nothing applies. ⚠ **No assignment means NO role, never a
 * default one** — a default here is a workspace that grants strangers a programme.
 */
export function effectiveRole(
  assignments: Assignment[],
  path: ScopePath,
  who: { id: string; groups?: string[] },
): ManageRole | null {
  const groups = who.groups ?? [];
  const applicable = assignments.filter((a) => {
    const object = path[a.scope];
    if (object === undefined) return false;
    if (a.objectId !== "" && a.objectId !== object) return false;
    return a.principal.kind === "user" ? a.principal.id === who.id : groups.includes(a.principal.id);
  });
  if (applicable.length === 0) return null;

  let best: Assignment | null = null;
  for (const a of applicable) {
    if (!best) {
      best = a;
      continue;
    }
    const depth = SCOPES.indexOf(a.scope) - SCOPES.indexOf(best.scope);
    if (depth > 0) {
      best = a;
    } else if (depth === 0) {
      const aUser = a.principal.kind === "user";
      const bUser = best.principal.kind === "user";
      if (aUser && !bUser) best = a;
      else if (aUser === bUser) best = leastPrivileged(a.role, best.role) === a.role ? a : best;
    }
  }
  return best!.role;
}

/** The dynamic views shared with this reader, directly or through a group. */
export function viewsFor(model: WorkspacePermissions, who: { id: string; groups?: string[] }): DynamicView[] {
  const groups = who.groups ?? [];
  return model.dynamicViews.filter((v) =>
    v.principals.some((p) => (p.kind === "user" ? p.id === who.id : groups.includes(p.id))),
  );
}

/**
 * Which columns a view's row filter depends on — D15(ii)'s input.
 *
 * ⚠ Asymmetric staleness ("losing access immediate, gaining it lazy") needs to know
 * when a cell edit could move a row into or out of somebody's set. This is that
 * answer, and it is an id list rather than a type system: it leaks nothing about what
 * any cell contains by existing, exactly as A5's derived-column list does not.
 */
export function filteredColumnIds(view: DynamicView): Set<string> {
  return new Set(view.rows.conditions.map((c) => c.columnId));
}

/**
 * The conditions a filter may use when it is acting as a PERMISSION — decided
 * 2026-07-30, and the restriction is the whole reason this can be evaluated here at
 * all.
 *
 * ⚠ **Manage's grid matches on FORMATTED text** (`formatCell`, per column type,
 * lowercased). Reproducing that server-side would mean vendoring Manage's column
 * semantics — a fifth coupling, of the worst kind, and cell parsing in the very
 * place A15 spent the whole design keeping it out of.
 *
 * ⚠ **So a SHARED view's filter is restricted to the cases where `formatCell` is the
 * IDENTITY**: equality and emptiness on `text` and single-`select` columns, whose
 * formatted text is the raw string. Both sides then agree by construction rather
 * than by two implementations being kept in step, which is the failure this family
 * has already had with `beats` and `entityKey` and does not need a third of.
 *
 * ⚠ **`multiSelect` is excluded deliberately**: its formatted form is
 * `value.join(", ")`, so an equality against one tag would silently mean "the whole
 * list is exactly this tag" — an author would read it as membership and be wrong.
 * ⚠ **`contains`, ranges and comparisons are excluded** because they are where
 * type-aware formatting starts to matter: "finish before March" is a date question,
 * and a server that answered it from a raw string would answer it differently.
 *
 * ⚠ **This restricts SHARING, not filtering.** An ordinary view filter keeps the
 * full condition set — it decides what a person sees of their OWN sheet, and gets
 * that answer from the grid. Only a filter that grants somebody else access is
 * limited, and `viewIsShareable` is what says so.
 */
export const SHAREABLE_OPS = ["equals", "notEquals", "isEmpty", "isNotEmpty"] as const;
export type ShareableOp = (typeof SHAREABLE_OPS)[number];

/**
 * Column types whose formatted text is their raw value. See `SHAREABLE_OPS`.
 *
 * ⚠ **`dropdown` is Manage's single-select, and this list said `select` until
 * 2026-07-30.** Nothing would have caught it: Manage never sends column types over
 * the wire, so this list is only ever consulted by a caller that supplies them —
 * and the check would simply have refused every view an author could actually
 * write, silently, as though the restriction were tighter than it is. ⚠ **Vendored
 * vocabulary is vendored vocabulary**: it must match `amalgative_manage/src/model/
 * column.ts`, not read like it does.
 */
export const SHAREABLE_COLUMN_TYPES = ["text", "dropdown"] as const;

export interface ShareableCheck {
  ok: boolean;
  /** Why not, in terms an authoring UI can show. Empty when `ok`. */
  reasons: string[];
}

/**
 * May this view be SHARED — i.e. used to grant somebody access?
 *
 * ⚠ **Fails closed and says why.** A view that cannot be evaluated identically on
 * both sides must not be shared at all: a filter the server reads differently from
 * the panel hands a subcontractor rows the author never saw in the exposure count,
 * which is the promise §14.4 exists to keep.
 *
 * ⚠ **A view with NO conditions is shareable and means every row**, which is what
 * an empty filter means everywhere else in the product. Its column list is what
 * narrows it, and an empty column list exposes nothing.
 */
export function viewIsShareable(
  view: DynamicView,
  /**
   * The sheet's column types, when the caller has them.
   *
   * ⚠ **MANAGE has them and this repo does not**, which is why this argument is
   * optional rather than required. A column type is structure, and the server has
   * never known a sheet's structure — the same blind spot that made
   * `editableColumns` an `Allow` and moved A5's declaration to a writer client.
   *
   * ⚠ **So the check is SPLIT, deliberately: each side enforces what it can see.**
   * The server checks the OPS, which are in the model it stores. Manage checks the
   * TYPES as well, at the moment somebody shares a view, because only Manage knows
   * that Finish is a date. Neither half is decorative — the ops check alone stops a
   * `contains` filter from being evaluated here at all.
   *
   * ⚠ **What that costs, stated plainly:** a client that shares a view over a date
   * column anyway gets it evaluated on the RAW value, which may not match what its
   * own panel previewed. The party harmed is the author who shared it, the recipient
   * still gets only that view's columns, and the shape is the same limit A5's
   * declaration has. Manage refusing to share it is what makes that unreachable in
   * practice.
   */
  columnType?: (columnId: string) => string | undefined,
): ShareableCheck {
  const reasons: string[] = [];
  for (const c of view.rows.conditions) {
    const op = (c as { op?: unknown }).op;
    if (typeof op !== "string" || !(SHAREABLE_OPS as readonly string[]).includes(op)) {
      reasons.push(`"${String(op)}" cannot be used in a shared view — only ${SHAREABLE_OPS.join(", ")}`);
    }
    if (!columnType) continue;
    const type = columnType(c.columnId);
    if (type === undefined) {
      reasons.push(`the filter names a column that is not on the sheet (${c.columnId})`);
    } else if (!(SHAREABLE_COLUMN_TYPES as readonly string[]).includes(type)) {
      reasons.push(`a ${type} column cannot be filtered on in a shared view — only ${SHAREABLE_COLUMN_TYPES.join(" and ")}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** One cell as the room holds it. */
export interface CellValueRef {
  rowId: string;
  columnId: string;
  value: unknown;
}

/**
 * The rows a shared view exposes — the resolution §10.2 puts on the HOST.
 *
 * ⚠ **Comparison is `String(value).toLowerCase()` on both sides**, matching
 * `arrange.ts`'s `matchesCondition` exactly for the restricted set (see
 * `SHAREABLE_OPS`). ⚠ An absent cell and an explicit empty string are the same
 * thing, as they are everywhere else in this product.
 *
 * ⚠ **An unshareable filter resolves to NO rows**, never to all of them. A view
 * whose conditions this cannot evaluate is one whose author's intent is unknown
 * here, and the safe reading of an unknown intent is that it grants nothing.
 */
export function matchingRowIds(
  view: DynamicView,
  rowIds: readonly string[],
  cells: readonly CellValueRef[],
  columnType?: (columnId: string) => string | undefined,
): Set<string> {
  if (!viewIsShareable(view, columnType).ok) return new Set();
  const conditions = view.rows.conditions;
  if (conditions.length === 0) return new Set(rowIds);

  const byRow = new Map<string, Map<string, unknown>>();
  for (const cell of cells) {
    let row = byRow.get(cell.rowId);
    if (!row) byRow.set(cell.rowId, (row = new Map()));
    row.set(cell.columnId, cell.value);
  }

  const text = (v: unknown): string => (v === null || v === undefined ? "" : String(v).toLowerCase());
  const out = new Set<string>();
  for (const rowId of rowIds) {
    const cellsOf = byRow.get(rowId);
    const results = conditions.map((c) => {
      const raw = cellsOf?.get(c.columnId);
      const want = text((c as { value?: unknown }).value);
      switch ((c as { op?: string }).op) {
        case "isEmpty":
          return text(raw) === "";
        case "isNotEmpty":
          return text(raw) !== "";
        case "equals":
          return text(raw) === want;
        case "notEquals":
          return text(raw) !== want;
        default:
          return false;
      }
    });
    const matched = view.rows.combinator === "or" ? results.some(Boolean) : results.every(Boolean);
    if (matched) out.add(rowId);
  }
  return out;
}

export interface ResolveInput {
  model: WorkspacePermissions;
  /**
   * ⚠⚠ **Internal: resolve WITHOUT §13.1's mention grants.** Used to answer "could
   * the granter see this row themselves" — and it is what stops a mention grant
   * being issued on the strength of another mention grant, which would let access
   * bootstrap itself along a chain nobody authorised.
   */
  withoutMentions?: boolean;
  /** Where the reader is standing — at minimum the workspace and the project. */
  path: ScopePath;
  reader: { id: string };
  /**
   * The sheet, for resolving a DYNAMIC VIEW's rows. Omit it and a view recipient
   * resolves to nothing — which is the right answer for a caller that cannot see
   * the sheet, and the wrong one to guess around.
   */
  sheet?: {
    rowIds: readonly string[];
    cells: readonly CellValueRef[];
    /** Optional — see `viewIsShareable`. The server does not have these. */
    columnType?: (columnId: string) => string | undefined;
  };
}

/**
 * The grant a reader gets, or `null` if they get nothing.
 *
 * ⚠ **`null` is not an error and callers must not treat it as one.** A reader with
 * no assignment is the ordinary case for a stranger, and the honest response is
 * `DENY_ALL` — `AuthResult.grant` left undefined resolves there already, which is
 * why omitting it was designed to be safe.
 *
 * ⚠ **A MEMBER sees the whole sheet and the roster; a dynamic-view recipient is not
 * resolved here at all** (see the header — the row filter has no evaluator yet, and
 * guessing is the one thing this must never do). A reader who holds only a view
 * therefore still gets nothing, which is exactly what they got before this module
 * existed. `seesRoster` follows membership rather than role, per §14.2: a `viewer`
 * who is a member sees the team, a `viewer` holding a view must not.
 */
/**
 * The rows §13.1's mentions grant this reader, and the columns that come with them.
 *
 * ⚠⚠ **THE GRANTER CHECK — this is the whole security of the feature.** §13.1:
 * "mentioning does not let somebody grant what they do not have." A commenter who
 * cannot see a row must not be able to mention anybody into it, and a client cannot
 * enforce that (invariant 6). So each grant is honoured only if its `grantedBy`
 * could see that row **themselves**.
 *
 * ⚠⚠ **The granter's own access is resolved WITHOUT mention grants, and that is what
 * stops privilege LAUNDERING.** Otherwise A mentions B into a row A only reached
 * because C mentioned A into it — access bootstrapping itself along a chain nobody
 * authorised, and a cycle for this function to fall into. **A mention grant may only
 * be issued by somebody with real access**: membership, or a dynamic view.
 *
 * ⚠ **The COLUMNS are the granter's, for the same reason as the row.** "Visibility
 * of that row" cannot mean more of it than the person who offered it can see —
 * otherwise mentioning is a way to widen a column set as well as a row set.
 */
function mentionedRows(
  input: ResolveInput,
  groups: string[],
): { rows: Set<string>; columns: Set<string> } {
  const rows = new Set<string>();
  const columns = new Set<string>();
  const { model, reader } = input;
  const mine = (model.mentionGrants ?? []).filter(
    (m) =>
      (m.principal.kind === "user" && m.principal.id === reader.id) ||
      (m.principal.kind === "group" && groups.includes(m.principal.id)),
  );
  if (mine.length === 0) return { rows, columns };

  // ⚠ One resolution per distinct granter, not per grant: a colleague who mentioned
  // somebody into thirty rows should cost one resolution, not thirty.
  const granterCache = new Map<string, Grant | null>();
  for (const m of mine) {
    /**
     * ⚠⚠ **Never on a shared scenario's thread** (Sequence 0.6.6). Its `rowId` is a thread key
     * (`scenario:…`), not a row: honouring "sight of row `scenario:x`" would put that key in a
     * narrowed reader's allow-list and hand them the conversation about a copy of EVERY row and
     * column — the very thing narrowing keeps from them. Sequence never issues one (a mention there
     * notifies and grants nothing, `commentsStore.ts`); this refuses one that arrives anyway,
     * silently, for the granter check's reason. `narrowComments` would still withhold the thread
     * from a rows-`some` grant — this keeps the key out of the grant altogether.
     */
    if (isScenarioThread(m.rowId)) continue;
    let granter = granterCache.get(m.grantedBy);
    if (granter === undefined) {
      // ⚠ `withoutMentions` is the recursion guard AND the laundering guard.
      granter = resolveGrant({ ...input, reader: { id: m.grantedBy }, withoutMentions: true });
      granterCache.set(m.grantedBy, granter);
    }
    // ⚠ **Refused when the granter cannot see the row** — silently, because the
    // mentioned person learning that a refusal happened would tell them the row
    // exists, which is what §14.2 withholds.
    if (!granter || !allows(granter.rows, m.rowId)) continue;
    rows.add(m.rowId);
    if (granter.columns.kind === "all") {
      // ⚠ A granter who sees every column grants every column of that ONE row. The
      // row list is still the only thing narrowing them, which is the point.
      columns.add("*all*");
    } else {
      for (const c of granter.columns.ids) columns.add(c);
    }
  }
  return { rows, columns };
}

export function resolveGrant(input: ResolveInput): Grant | null {
  const { model, path, reader, sheet } = input;
  const groups = groupsOf(model, reader.id);
  const role = effectiveRole(model.assignments, path, { id: reader.id, groups });
  // ⚠ Skipped entirely when resolving a GRANTER — see `withoutMentions`.
  const mentioned = input.withoutMentions
    ? { rows: new Set<string>(), columns: new Set<string>() }
    : mentionedRows(input, groups);

  if (role === null) {
    /**
     * Not a member — but they may hold a DYNAMIC VIEW (§14.2), which is the whole
     * mechanism for the twenty subcontractors who update a programme none of them is
     * licensed for.
     *
     * ⚠ **Membership is tried FIRST and a member never falls through to here.** A
     * view is a narrowing of somebody else's sheet; resolving it for a member would
     * be a way to end up with LESS than their role grants, decided by whichever
     * check ran first.
     *
     * ⚠ **No sheet means no rows, and no rows means no grant** — an unresolvable
     * view grants nothing rather than everything.
     */
    const views = viewsFor(model, { id: reader.id, groups });
    /**
     * ⚠ **`mentioned.rows` is checked HERE and not only below**, because §13.1's
     * mention can be somebody's ONLY access — a subcontractor with no membership and
     * no dynamic view, mentioned into one row. The first draft returned on
     * `views.length === 0` and that person resolved to nothing, which would have
     * made the whole decision inert while every unit test of the grant itself passed.
     *
     * ⚠ `!sheet` still refuses everything: a caller who cannot see the sheet cannot
     * resolve a view's rows, and guessing around that is what §14.2 forbids.
     */
    if (!sheet) return null;
    if (views.length === 0 && mentioned.rows.size === 0) return null;
    const rows = new Set<string>();
    const columns = new Set<string>();
    const editable = new Set<string>();
    let any = false;
    for (const view of views) {
      if (!viewIsShareable(view, sheet.columnType).ok) continue;
      any = true;
      for (const id of matchingRowIds(view, sheet.rowIds, sheet.cells, sheet.columnType)) rows.add(id);
      // ⚠ Several views UNION, which is what holding two of them means. `makeGrant`
      // then drops an editable column that is not visible, so a column editable in
      // one view and hidden in the other stays editable — it IS visible, via the
      // other view, and pretending otherwise would refuse a write the author allowed.
      for (const id of view.columnIds) columns.add(id);
      for (const id of view.editableColumnIds) editable.add(id);
    }
    /**
     * ⚠ §13.1's mentions can be somebody's ONLY access — a subcontractor with no
     * membership and no view, mentioned into one row. Resolving those before the
     * `!any` check is what lets that person exist.
     */
    if (!any && mentioned.rows.size === 0) return null;
    if (mentioned.rows.size > 0) {
      for (const id of mentioned.rows) rows.add(id);
      // ⚠ `*all*` means the granter saw every column; the ROW list is what narrows
      // this reader, exactly as it narrows a view recipient.
      if (mentioned.columns.has("*all*")) return makeGrant({
        role: editable.size > 0 ? "editor" : "viewer",
        rows: some(rows),
        columns: ALL,
        editableColumns: editable,
        seesRoster: false,
      });
      for (const id of mentioned.columns) columns.add(id);
    }
    return makeGrant({
      // ⚠ A recipient writes only where a view says so, so the ROLE is the floor
      // that lets `mayWrite` reach the per-column question at all. `editor` here
      // means "may write the columns this view marks editable", never more.
      role: editable.size > 0 ? "editor" : "viewer",
      rows: some(rows),
      columns: some(columns),
      editableColumns: editable,
      // ⚠ **FALSE, and this is §14.2's fourth clause.** A recipient "never sees the
      // sheet, the other rows, the hidden columns, or each other" — narrow every
      // cursor perfectly and a roster still hands them every rival's name.
      seesRoster: false,
    });
  }

  const wire = serverRole(role);
  return makeGrant({
    role: wire,
    rows: ALL,
    columns: ALL,
    // ⚠ **Every column, said as `ALL` rather than listed** — and this is why the
    // wiring needs no sheet at join time. The server has never known a sheet's
    // columns (a column is structure; the wire carries cell and row ops, and `Room`
    // holds rows, cells and a host-declared derived-column set). Asking `authorize`
    // for a column list would have meant inventing one.
    // ⚠ `makeGrant` still drops what a non-writing role was handed, so a `viewer`
    // ends up with nothing whatever is passed here.
    editableColumns: ALL,
    // ⚠ A member of the sheet sees the other members (§13.3's roster axis). This is
    // the ONE place allowed to say so, and it says so because membership was
    // established above — never because the role looked senior enough.
    seesRoster: true,
  });
}
