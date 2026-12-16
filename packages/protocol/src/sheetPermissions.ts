/**
 * Per-reader, per-row, per-column filtering — the server half of Manage's §14.
 *
 * `docs/hosting.md` §2.6 in `amalgative_manage` calls this "the single largest
 * new capability, and the most security-sensitive": dynamic views are how a
 * subcontractor sees their twelve rows and six columns of a four-hundred-row
 * programme, and **"a client-side filter would be a UI convenience wearing a
 * permission's clothes."** This module is the server-side answer, so it is pure,
 * exhaustively tested, and fails CLOSED everywhere it is unsure.
 *
 * ## Vendored — KEEP IN SYNC WITH MANAGE
 *
 * Source of truth is the client: `amalgative_manage/src/model/permissions.ts`
 * (roles, capabilities, dynamic views). Manage authors these rules; this repo
 * evaluates them. Same arrangement as `markup.ts` and the editor, and the same
 * rule applies — bump `PERMISSION_SCHEMA_VERSION` when a change would make an
 * old and a new client disagree about what a grant MEANS.
 *
 * ⚠ **Manage has six roles; the wire has four.** Manage down-maps before it
 * gets here (`serverRole()`): `admin` and `editorNoShare` both arrive as
 * `editor`, because a sync room has no admin and "cannot invite" is not the
 * room's to enforce. Do not re-derive the six here — a room that inferred an
 * admin from a message would hold a permission the client could forge.
 *
 * ## The one rule this file exists to keep
 *
 * A reader is sent **only** what their grant allows, and every op they receive
 * is narrowed the same way as the snapshot they started from. If those two ever
 * disagree, a reader assembles — from ops alone — a row they were never sent.
 */

import { z } from "zod";
import type { SheetPresence } from "./sheet.ts";

/** Bump the MAJOR when the meaning of a grant changes incompatibly. */
export const PERMISSION_SCHEMA_VERSION = "1.0.0";

/** The wire's four roles. See the note above about Manage's six. */
export const WireRoleSchema = z.enum(["owner", "editor", "commenter", "viewer"]);
export type WireRole = z.infer<typeof WireRoleSchema>;

/**
 * An allow-list, or "everything".
 *
 * ⚠ **Resolved ids, never a filter to evaluate.** A dynamic view says "rows
 * where Contractor = them"; the SERVER resolves that against the sheet and puts
 * the resulting ids here. Shipping the condition to the client and trusting it
 * to apply it is precisely the failure §2.6 names.
 */
export type Allow = { kind: "all" } | { kind: "some"; ids: ReadonlySet<string> };

export const ALL: Allow = { kind: "all" };

export function some(ids: Iterable<string>): Allow {
  return { kind: "some", ids: new Set(ids) };
}

/**
 * ⚠ **Exported since 2026-07-31 for §13.1's granter check** — `permissionModel.ts`
 * asks whether a mention grant's granter could see the row. **Exported rather than
 * copied**: a second implementation of "may this id be seen" is how two answers to
 * the same question start disagreeing, and this one is the question.
 */
export function allows(a: Allow, id: string): boolean {
  return a.kind === "all" || a.ids.has(id);
}

/** Is this an `Allow` rather than a bare list of ids? */
function isAllow(v: Allow | Iterable<string>): v is Allow {
  return typeof v === "object" && v !== null && "kind" in v;
}

/**
 * What one reader may see and write in one room.
 *
 * ⚠ There is no "deny" list, deliberately. Permission is expressed as what is
 * ALLOWED, so the failure mode of a missing entry is that a reader sees less
 * than intended rather than more. A deny-list gets this backwards: forget an
 * entry and the row leaks.
 */
export interface Grant {
  role: WireRole;
  rows: Allow;
  columns: Allow;
  /**
   * Of the visible columns, the ones this reader may write.
   *
   * ⚠ **An `Allow`, like `rows` and `columns` beside it, and it was a bare set
   * until 2026-07-30.** The asymmetry was not a style choice with hindsight — it
   * was unbuildable. A member with an editor role may write EVERY column, and
   * expressing that as a list of ids requires knowing the sheet's columns, which
   * **the server has never known**: a column is structure, the wire carries only
   * cell and row ops, and `Room` holds nothing but rows, cells and the per-sheet
   * derived-column set a host declares. `{kind:"all"}` says the true thing without
   * inventing a list.
   *
   * ⚠ Still narrowed against `columns` by `makeGrant`, so it stays safe to read on
   * its own — see there.
   */
  editableColumns: Allow;
  /**
   * Is this reader shown the OTHER members of the room?
   *
   * ⚠ **§14.2's fourth clause, and the one that is not about rows or columns.** A
   * dynamic-view recipient "never sees the sheet, the other rows, the hidden
   * columns, **or each other**." The presence roster is where that dies: it leaks
   * nothing about the programme and every other subcontractor's *name*, and it
   * does it without anyone deciding to, because the roster is the one payload
   * that is about people rather than rows. Narrow every cursor perfectly and a
   * recipient still receives the guest list.
   *
   * ⚠ **Not derivable from `role`, which is why it is stored.** A `viewer` who is
   * a member of the sheet legitimately sees the team; a `viewer` holding a dynamic
   * view must not. The difference is how the grant was ISSUED, and only the issuer
   * knows it — so this is the server's to set and never an author's to toggle per
   * view (`amalgative_manage/src/model/permissions.ts` records that too).
   */
  seesRoster: boolean;
}

/** A viewer's grant over nothing — the safe default for an unresolved reader. */
export const DENY_ALL: Grant = {
  role: "viewer",
  rows: some([]),
  columns: some([]),
  editableColumns: some([]),
  // Nobody, not even the room's membership. See `seesRoster`.
  seesRoster: false,
};

/** May this role write cells at all, before any per-column question? */
export function roleCanWrite(role: WireRole): boolean {
  return role === "owner" || role === "editor";
}

// ---------------------------------------------------------------------------
// The shapes this module filters
// ---------------------------------------------------------------------------

/**
 * The minimum a cell-bearing message must carry to be filtered.
 *
 * ⚠ Structural on purpose. Manage's wire schema is ROADMAP 4.2 and is not
 * written yet; defining it here would be inventing it. Anything naming a row and
 * a column can be filtered today, and 4.2's ops will satisfy this by
 * construction rather than by a conversion step someone has to remember.
 */
export interface CellRef {
  rowId: string;
  columnId: string;
}

export interface RowRef {
  rowId: string;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * The cells of a snapshot this reader may see.
 *
 * ⚠ Both axes, and the row axis first: a reader who may not see the row must
 * not receive its cells even in a column that is otherwise visible to them.
 */
export function filterCells<T extends CellRef>(cells: readonly T[], grant: Grant): T[] {
  return cells.filter((c) => allows(grant.rows, c.rowId) && allows(grant.columns, c.columnId));
}

export function filterRows<T extends RowRef>(rows: readonly T[], grant: Grant): T[] {
  return rows.filter((r) => allows(grant.rows, r.rowId));
}

/**
 * One op, narrowed for one reader — or `null` when they may not know it happened.
 *
 * ⚠ **Withheld whole, never blanked.** An op delivered with its value stripped
 * still tells the reader that a cell they cannot see just changed, which over a
 * working day is a map of the rows that exist. §2.6 makes the same point about
 * presence, and it is the same leak: metadata about invisible data is visible
 * data.
 */
export function filterOp<T extends CellRef>(op: T, grant: Grant): T | null {
  return allows(grant.rows, op.rowId) && allows(grant.columns, op.columnId) ? op : null;
}

export function filterOps<T extends CellRef>(ops: readonly T[], grant: Grant): T[] {
  return ops.filter((op) => filterOp(op, grant) !== null);
}

/**
 * One person's sheet anchor, narrowed for one reader — §2.6's stated design
 * consequence: "a reader must not learn that rows exist by watching someone
 * else's cursor move through them."
 *
 * The member is **kept, and their position is reduced.** Dropping them would be
 * its own lie — they are legitimately in the room — and would make the roster
 * flicker as they moved in and out of the reader's rows, which is the same signal
 * by a slower route.
 *
 * Three rules, in this order:
 *
 * 1. ⚠ **Row invisible → the whole position goes**, column included. Keeping the
 *    column would say "somebody is on the Duration column of a row you cannot
 *    see", which is the row-existence leak with an extra step.
 * 2. ⚠ **Column invisible → the column goes**, the row stays. A dynamic view
 *    exposing six of twelve columns must not report activity in the other six;
 *    §14.2 promises the recipient is never told what to ignore.
 * 3. ⚠ **`editing` goes with whatever was withheld.** "Somebody is typing on this
 *    row, in no cell you can see" is rule 2's disclosure by another route — and
 *    over a working day it maps the hidden columns as reliably as showing them.
 *
 * ⚠ **Every result is a shape the reader already sees for innocent reasons**, and
 * that is the property to preserve if this is ever changed. Rule 2 leaves a row
 * with no column, which is a whole-row selection. Rule 1 leaves a sheet with no
 * position, which is somebody who clicked away from the grid. A narrowing that
 * produced a *distinctive* shape would announce itself, and "that person is
 * somewhere you may not look" is the one fact §14.2 exists not to state.
 */
/**
 * §13.4's history, narrowed to what one reader may see.
 *
 * ⚠⚠ **History is a SECOND PATH TO THE SAME CELL VALUES.** An entry carries the
 * value before a change and the value after it, so a reader outside §14.2's filter
 * seeing one reconstructs the programme an entry at a time — the front door
 * carefully locked and the window left open.
 *
 * ⚠ **The WHOLE entry is dropped, never reduced.** `narrowSheetPresence` above keeps
 * a member and blanks their position, because a person is legitimately in the room.
 * An entry is different: it exists only to carry a value, so a "narrowed" entry with
 * its values stripped would still disclose that a row changed, when, and by whom —
 * and **row existence is precisely what §14.2 withholds**.
 *
 * ⚠ **A `rowDelete` is filtered on the row axis too.** It has no column and no
 * value, and it is still the statement "this row existed and is gone", which is the
 * same disclosure by a quieter route.
 *
 * ⚠ **Structurally typed** so it lives here beside `allows` rather than importing
 * the entry schema — this module says it is the ONE narrowing site, and a second one
 * elsewhere is how two filters start disagreeing.
 */
export function narrowHistory<T extends { rowId: string; columnId?: string }>(
  entries: readonly T[],
  grant: Grant,
): T[] {
  return entries.filter((e) => {
    if (!allows(grant.rows, e.rowId)) return false;
    if (e.columnId !== undefined && !allows(grant.columns, e.columnId)) return false;
    return true;
  });
}

/**
 * §13.1's comments, narrowed to what one reader may see.
 *
 * ⚠⚠ **A comment op does NOT carry its row, except `post`.** An edit, react,
 * resolve or delete names a comment id and nothing else, so the row can only come
 * from what the room learned when the post arrived. The caller supplies it through
 * `rowOf`, and the three answers are deliberately distinct:
 *
 * - a **row id** — allowed iff the reader may see that row;
 * - **`null`** — §13.1's sheet-level conversation, which is about no row, so there
 *   is no row existence to protect and every member of the room may see it;
 * - **`undefined`** — *the row is not known*, which is **WITHHELD**.
 *
 * ⚠⚠ **`undefined` must never be treated as `null`.** They are one keystroke apart
 * and mean opposite things: "I could not work out which row this belongs to" versus
 * "it belongs to no row". Collapsing them turns every unattributable comment into a
 * sheet-level one that everybody sees — which is precisely a comment on a row the
 * reader was not allowed to know exists. Fail closed.
 *
 * ⚠ **The whole op is dropped, never reduced**, for `narrowHistory`'s reason: a
 * stripped comment op still says that a conversation is happening on a row, and row
 * existence is what §14.2 withholds.
 *
 * ⚠ **No COLUMN axis for a row's thread.** A comment belongs to a row, not a cell, so there
 * is no column to filter on — and reaching for `filterOp` here (which requires one) would
 * refuse every comment.
 *
 * ⚠⚠ **Except a SHARED SCENARIO's thread** (Sequence 0.6.6, wire 1.4.0) — see
 * `isScenarioThread`. Its "row" is a thread key, and what it discusses is a copy of every row
 * AND every column, so it is narrowed on both axes at once: only a full member is sent it.
 */
export function narrowComments<T>(
  ops: readonly T[],
  rowOf: (op: T) => string | null | undefined,
  grant: Grant,
): T[] {
  return ops.filter((op) => {
    const rowId = rowOf(op);
    if (rowId === undefined) return false;
    if (rowId === null) return true;
    if (isScenarioThread(rowId)) return seesWholeSheet(grant);
    return allows(grant.rows, rowId);
  });
}

/**
 * Is this comment `rowId` a shared scenario's thread rather than a row — Sequence 0.6.6?
 *
 * ⚠⚠ **Sequence puts a scenario's conversation in the comment's `rowId`**, as `scenario:<id>` for
 * the scenario and `scenario:<id>:<rowId>` for one of its tasks (`model/scenarioShare.ts`
 * `scenarioThreadId`), because the comment op is `.strict()` here and a new field would have every
 * such comment refused. No real row id collides (they are `row_…`).
 *
 * ⚠ **The prefix alone decides, deliberately wider than Sequence's `isScenarioThread`** (which
 * also wants a non-empty scenario id after it): anything spelled `scenario:` is treated as a
 * scenario thread here, so a malformed key fails CLOSED — withheld from narrowed readers — rather
 * than being read as an ordinary row a mention could open.
 *
 * ⚠ The row axis alone does not protect it: a reader with every row and SOME columns holds
 * `rows: ALL`, which "allows" any key — and the thread is about the hidden columns too.
 */
export function isScenarioThread(rowId: string | null | undefined): boolean {
  return typeof rowId === "string" && rowId.startsWith(SCENARIO_THREAD_PREFIX);
}

/** The prefix of a shared scenario's thread key — Sequence's `THREAD_PREFIX`, byte for byte. */
export const SCENARIO_THREAD_PREFIX = "scenario:";

/**
 * Does this grant see the WHOLE sheet — every row and every column? Membership's grant
 * (`permissionModel.ts`), never a view's. ⚠ Fails closed: `DENY_ALL` answers no.
 */
function seesWholeSheet(grant: Grant): boolean {
  return grant.rows.kind === "all" && grant.columns.kind === "all";
}

/**
 * May this reader write a comment on this row?
 *
 * ⚠ **Row axis only — deliberately NOT `mayWrite`.** `mayWrite` takes a `CellRef`
 * and gates on the column and on `editableColumns`; a comment is attached to a row
 * and has no column, so routing it through there would demand an invented column id
 * and refuse on `readonly-column` for anything sensible passed in. A read-only
 * COLUMN says nothing about whether somebody may discuss the row.
 *
 * ⚠ `undefined` — an unknown row — is refused, matching `narrowComments`. A write
 * whose target cannot be located is not a write we can check.
 */
export function mayCommentWrite(grant: Grant, rowId: string | null | undefined): WriteRefusal {
  if (!roleCanWrite(grant.role)) return { ok: false, reason: "role" };
  if (rowId === undefined) return { ok: false, reason: "row" };
  if (rowId === null) return { ok: true };
  // ⚠ A shared scenario's thread (Sequence 0.6.6): only a full member, as `narrowComments` — a
  // reader who is never sent the thread may not write into it. Refused `row`, the answer a
  // row-narrowed reader already gets for a key they may not see; it says nothing about columns.
  if (isScenarioThread(rowId)) return seesWholeSheet(grant) ? { ok: true } : { ok: false, reason: "row" };
  if (!allows(grant.rows, rowId)) return { ok: false, reason: "row" };
  return { ok: true };
}

export function narrowSheetPresence(p: SheetPresence, grant: Grant): SheetPresence {
  if (p.rowId !== null && !allows(grant.rows, p.rowId)) {
    return { sheetId: p.sheetId, rowId: null, columnId: null, editing: false };
  }
  if (p.columnId !== null && !allows(grant.columns, p.columnId)) {
    return { ...p, columnId: null, editing: false };
  }
  return p;
}

/** The minimum a roster entry must carry to be narrowed. */
export interface RosterEntry {
  clientId: string;
  presence: { sheet?: SheetPresence };
}

/**
 * A room's roster as one reader may see it — **both** axes of §2.6's presence
 * filtering, at one call site.
 *
 * ⚠ **The roster axis first, and it is the one that is easy to miss.** §14.2: a
 * dynamic-view recipient never sees "each other". Without `seesRoster` a
 * subcontractor is handed the name of every other subcontractor on the job — no
 * row, no cell, no column, and still a disclosure, because the roster is the one
 * payload that is about people rather than about the programme. `filterCells` and
 * `filterOps` cannot catch it: there is nothing in a name to filter.
 *
 * ⚠ **The reader always sees themselves**, and their own anchor is NOT narrowed.
 * It is their own cursor; they authored it. Narrowing it would make a person's
 * caret jump on their own screen, and it protects nobody from anything.
 *
 * ⚠ **`seesRoster: false` returns exactly one entry, never zero.** A reader
 * absent from their own roster reads as "not connected" to any client that counts
 * the room — and `DENY_ALL` reaching here must degrade to "alone", which is a
 * true statement about what that reader may know, rather than to "gone", which is
 * a false one about them.
 */
export function filterRoster<T extends RosterEntry>(
  members: readonly T[],
  grant: Grant,
  selfClientId: string,
): T[] {
  const visible = grant.seesRoster
    ? members
    : members.filter((m) => m.clientId === selfClientId);
  return visible.map((m) => {
    if (m.clientId === selfClientId || !m.presence.sheet) return m;
    return { ...m, presence: { ...m.presence, sheet: narrowSheetPresence(m.presence.sheet, grant) } };
  });
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * ⚠ `derived-column` and `columns-undeclared` are **A5**, not permission — `plan.md` A5,
 * "sync the inputs, never the outputs". They live in this union because a caller handles one
 * list of refusals, but they answer a different question: `readonly-column` means
 * *you* may not write this, `derived-column` means *nobody* may. Collapsing them
 * would tell a subcontractor to ask for access to a column no human can edit.
 *
 * ⚠ `column-deleted` (wire 1.3.0) is not permission either: the column's winning definition
 * is a delete, so a value for it has nowhere to live — Sequence's delete takes the column's
 * values with it. Like A5 it is asked only AFTER every permission gate, so it is only ever
 * said about a column the writer may see (and has been sent the delete of). A newer add of
 * the column lifts it. ⚠ Server-side only: the wire carries `reason` as a plain string
 * (`sheetRefused`), so a client that predates it reads it as an unknown reason, not a bad frame.
 *
 * ⚠ `not-sharer` and `too-large` (wire 1.4.0) are about a shared scenario's `scenario` op only:
 * a write to a scenario somebody ELSE is sharing (or a header naming somebody else as its
 * sharer), and a single op larger than the room keeps. Both are asked only after the permission
 * gates (`role`), so a reader who may not know scenarios exist hears `role` and nothing more.
 * Sequence words both (`offlineChanges.ts` `refusalWords`); server-side strings like the rest.
 */
export type WriteRefusal =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "role"
        | "row"
        | "column"
        | "readonly-column"
        | "derived-column"
        | "columns-undeclared"
        | "column-deleted"
        | "row-deleted"
        | "not-sharer"
        | "too-large";
    };

/**
 * May this reader write this cell?
 *
 * ⚠ Every gate is checked, and the ROW gate comes before the column one, so the
 * refusal reason cannot itself leak: telling a reader "that column is read-only"
 * about a row they cannot see would confirm the row exists.
 *
 * ⚠ A write to a cell the reader cannot SEE is refused even when the column is
 * listed as editable. Otherwise a dynamic view granting "% Complete" would let
 * someone write % Complete on all four hundred rows, having been shown twelve.
 */
export function mayWrite(grant: Grant, ref: CellRef): WriteRefusal {
  if (!roleCanWrite(grant.role)) return { ok: false, reason: "role" };
  if (!allows(grant.rows, ref.rowId)) return { ok: false, reason: "row" };
  if (!allows(grant.columns, ref.columnId)) return { ok: false, reason: "column" };
  if (!allows(grant.editableColumns, ref.columnId)) return { ok: false, reason: "readonly-column" };
  return { ok: true };
}

/**
 * Build a grant, refusing the combinations that are meaningless or unsafe.
 *
 * ⚠ **An editable column that is not visible is DROPPED rather than honoured.**
 * Manage's panel warns an author about it; the server must not act on it, or a
 * view could grant writes to a column the reader was never shown. `mayWrite`
 * checks visibility first in any case, so this is belt and braces on purpose:
 * `editableColumns` is then safe for anything else to read ON ITS OWN, which a
 * field that could say "all" while the columns said "these three" would not be.
 *
 * ⚠ That is why "editable: everything" narrows to the VISIBLE columns rather than
 * staying `all` — the two together must never be able to over-state.
 */
export function makeGrant(input: {
  role: WireRole;
  rows: Allow;
  columns: Allow;
  /** An `Allow`, or the ids — a plain list is still the common case for a view. */
  editableColumns?: Allow | Iterable<string>;
  /** ⚠ Defaults to FALSE — see `seesRoster`. Membership must say so out loud. */
  seesRoster?: boolean;
}): Grant {
  const asked: Allow =
    input.editableColumns === undefined
      ? some([])
      : isAllow(input.editableColumns)
        ? input.editableColumns
        : some(input.editableColumns);

  let editable: Allow;
  if (asked.kind === "all") {
    // Everything the reader can SEE. `all` survives only when the columns are `all`
    // too; otherwise it collapses to the visible list, which is the same permission
    // stated in a form nothing can misread.
    editable = input.columns.kind === "all" ? ALL : some(input.columns.ids);
  } else {
    editable = some([...asked.ids].filter((id) => allows(input.columns, id)));
  }

  // A role that cannot write has no editable columns, whatever it was handed.
  return {
    role: input.role,
    rows: input.rows,
    columns: input.columns,
    editableColumns: roleCanWrite(input.role) ? editable : some([]),
    seesRoster: input.seesRoster ?? false,
  };
}
