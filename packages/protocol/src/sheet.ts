/**
 * Vendored SHEET wire schema — KEEP IN SYNC WITH MANAGE.
 *
 * Source of truth is the client:
 *   amalgative_manage/src/model/wire.ts   (SheetOp, CellOp, RowOp, RowDeleteOp,
 *                                          ResourceCalendarOp — wire 1.1.0,
 *                                          RecurrenceOp — wire 1.2.0,
 *                                          ColumnOp — wire 1.3.0,
 *                                          ScenarioOp — wire 1.4.0)
 *   ⚠ Manage is Sequence now: `amalgative_sequence/src/model/wire.ts`.
 *
 * Second instance of the coupling `markup.ts` already has with the editor, and
 * the same discipline: validate only the invariants the server must agree
 * about — an op names a sheet, a row, and (for a cell) a column, and carries a
 * Lamport stamp — and leave the cell VALUE alone. A server that parsed cell
 * values would need a deploy every time a column type gained a shape, and
 * `amalgative_manage` A15 already puts cell content on the TypeScript side of
 * that line.
 *
 * `SHEET_SCHEMA_VERSION` mirrors Manage's `WIRE_SCHEMA_VERSION` and is bumped
 * on the same rule: when a change would make an old and a new client disagree
 * about what an op MEANS — never for a passthrough value.
 *
 * ⚠ **What this file does NOT do is enforce A5.** "Sync the inputs, never the
 * outputs" needs the sheet's COLUMNS to know which are derived, and the room
 * does not hold them yet. Manage refuses those ops at the client
 * (`validateCellOp`), and `docs/hosting.md` §2.3 requires the server to refuse
 * them too rather than trust the client — that gate lands with the sheet room.
 * Until then, do not read this schema as a permission to accept anything.
 */

import { z } from "zod";

/**
 * Mirrors `WIRE_SCHEMA_VERSION` in Manage (now Sequence, `src/model/wire.ts`).
 *
 * ⚠ **1.1.0 is the `resourceCalendar` kind, 1.2.0 the `recurrence` kind and 1.3.0 the `column`
 * kind (all Sequence 0.6.5); 1.4.0 the `scenario` kind (Sequence 0.6.6)** — MINOR bumps, because
 * each adds a kind and changes the meaning of none. ⚠⚠ **It is NOT `PROTOCOL_VERSION`**, which is an
 * exact-equality gate at `hello` (`ws-host`): moving that would refuse every client in the
 * field, including the Sequence builds that never send a calendar. Nothing at the handshake
 * reads this constant; it is the vendoring stamp `vendorDrift.test.ts` (2) compares.
 */
export const SHEET_SCHEMA_VERSION = "1.4.0";
export const SHEET_SCHEMA_MAJOR = 1;

const stamp = { ts: z.number().int().nonnegative(), author: z.string().min(1) };

/**
 * A cell value, passed through.
 *
 * ⚠ Loose on purpose — see the header. The union exists so a value is JSON the
 * op-log can persist, not so the server can reason about it.
 */
export const SheetValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.string()),
]);

/** Write one cell. The LWW entity is `(sheetId, rowId, columnId)`. */
export const CellOpSchema = z
  .object({
    kind: z.literal("cell"),
    sheetId: z.string().min(1),
    rowId: z.string().min(1),
    columnId: z.string().min(1),
    value: SheetValueSchema,
    ...stamp,
  })
  .strict();
export type CellOp = z.infer<typeof CellOpSchema>;

/** Create or re-parent a row. `order` is opaque — the server never sorts by it. */
export const RowOpSchema = z
  .object({
    kind: z.literal("row"),
    sheetId: z.string().min(1),
    rowId: z.string().min(1),
    parentId: z.string().nullable().default(null),
    order: z.string().min(1),
    ...stamp,
  })
  .strict();
export type RowOp = z.infer<typeof RowOpSchema>;

/**
 * Delete a row — the tombstone unit.
 *
 * ⚠ There is no cell delete, and that is Manage's decision, not an omission:
 * clearing a cell is a `cell` op with a null value and races like an edit. A
 * server that invented a cell tombstone would make "cleared" and "deleted"
 * indistinguishable in the history the client reports (§13.4).
 */
export const RowDeleteOpSchema = z
  .object({
    kind: z.literal("rowDelete"),
    sheetId: z.string().min(1),
    rowId: z.string().min(1),
    ...stamp,
  })
  .strict();
export type RowDeleteOp = z.infer<typeof RowDeleteOpSchema>;

/**
 * Set or clear ONE PERSON's own calendar on a sheet — Sequence §4.1's resource calendar
 * (Sequence 0.6.5, wire 1.1.0). Vendored field for field from Sequence's
 * `ResourceCalendarOpSchema`, `.strict()` and all.
 *
 * ⚠ **The LWW entity is `(sheetId, "resourceCalendar", resourceId)` and the value is the WHOLE
 * calendar.** A week, hours and leave written at different moments by different people would
 * otherwise combine into a calendar nobody wrote, so the later write replaces it entirely.
 *
 * ⚠ **`value` is passed through, like a cell's** — a record the receiving client parses with
 * its own `ResourceCalendarSchema`. The server checks that it is an object (or `null`, which
 * REMOVES the calendar) and nothing more: a server that parsed calendars would need a deploy
 * every time Sequence's calendar gained a field. Its size is bounded by the socket's
 * `maxPayload`, like every other frame.
 *
 * ⚠⚠ **No `rowId`, and that is what makes it different on this side.** Every other sheet op
 * is gated and narrowed on the row axis; a calendar sits on no row and moves the dates of every
 * task its person drives, including rows a narrowed reader cannot see. `Room` therefore serves
 * and accepts it only for a grant that sees the WHOLE sheet — see `Room.mayKnowCalendars`.
 *
 * ⚠ **Always in a frame of its own, in BOTH directions.** A client that predates 1.1.0 rejects
 * a whole `sheetOp` frame naming a kind it does not know, so the room never mixes one into a
 * frame with cells or rows (`sheetOpFrames` in `sync-core`).
 */
export const ResourceCalendarOpSchema = z
  .object({
    kind: z.literal("resourceCalendar"),
    sheetId: z.string().min(1),
    resourceId: z.string().min(1),
    value: z.record(z.unknown()).nullable(),
    ...stamp,
  })
  .strict();
export type ResourceCalendarOp = z.infer<typeof ResourceCalendarOpSchema>;

/**
 * Set or clear ONE recurring task's pattern — Sequence 0.6.5's recurring tasks, wire 1.2.0.
 * Vendored field for field from Sequence's `RecurrenceOpSchema`, `.strict()` and all.
 *
 * ⚠ **The LWW entity is `(sheetId, "recurrence", rowId)`, `rowId` being the recurring task's
 * SUMMARY row, and the value is the WHOLE pattern** — the rhythm, the start, the end and the list
 * of occurrence row ids — so two people editing the pattern at once cannot combine into a rhythm
 * neither chose.
 *
 * ⚠ **The occurrence ROWS are not in here.** They are ordinary `row` and `cell` ops, sent by
 * Sequence in the same commit BEFORE this one, and narrowed like every other row. A client that
 * cannot read this kind still has every occurrence on its date.
 *
 * ⚠ **`value` is passed through**, like a calendar's — a record the receiving client parses
 * with its own `RecurrenceSchema`; `null` means the task stopped repeating (or was deleted). The
 * server checks it is an object or `null` and nothing more.
 *
 * ⚠⚠ **It names a row, but the row axis alone cannot narrow it.** The value lists the
 * occurrence rows and restates their dates and duration, and a dynamic view's rows are matched
 * one by one with no hierarchy, so a recipient routinely sees a summary without all of its
 * occurrences. `Room` therefore serves and accepts it only for a grant that sees the summary row
 * AND every other row and column — see `Room.mayKnowRecurrences`.
 *
 * ⚠ **Always in a frame of its own, in BOTH directions** — `resourceCalendar`'s rule
 * (`sheetOpFrames` in `sync-core`).
 */
export const RecurrenceOpSchema = z
  .object({
    kind: z.literal("recurrence"),
    sheetId: z.string().min(1),
    rowId: z.string().min(1),
    value: z.record(z.unknown()).nullable(),
    ...stamp,
  })
  .strict();
export type RecurrenceOp = z.infer<typeof RecurrenceOpSchema>;

/**
 * Add, change, move or delete ONE column's shared definition — Sequence 0.6.5's live column sync,
 * wire 1.3.0. Vendored field for field from Sequence's `ColumnOpSchema`, `.strict()` and all.
 *
 * ⚠ **The LWW entity is `(sheetId, "column", columnId)` and the value is the WHOLE definition** —
 * name, type, description, formula, validation, options, system role, header angle and alignment —
 * so a rename and a retype made at once cannot combine into a column neither person described.
 * Each person's own way of looking (`width`, `hidden`) and the `id` (it is `columnId`) are not in
 * it; Sequence strips them on the way out and ignores them on the way in.
 *
 * ⚠ **`value` is passed through**, like a calendar's: a record Sequence parses with its own
 * `ColumnSchema`, or `null`, which means the column was DELETED. The server checks it is an object
 * or `null` and nothing more — with ONE exception on the way OUT: a column-narrowed reader is sent
 * it without its `formula` (`Room.narrow`, which says why).
 *
 * ⚠ **`after` is where the column sits**: the id of the column before it, `null` for first,
 * ABSENT for "no position". The room rewrites it for a reader who may not know the column it
 * names — never the stored op (`Room.narrow`).
 *
 * ⚠⚠ **This is the first sheet op about STRUCTURE.** The server still does not know what a column
 * IS — it never reads a type or a formula to decide anything — but it now holds every column's
 * definition as an opaque winning op, narrowed on the column axis like a cell.
 *
 * ⚠ **Always in a frame of its own, FIRST, in both directions** — a column must reach a reader
 * before the cells written to it, and a peer that predates the kind refuses the whole frame naming
 * it (`sheetOpFrames` in `sync-core`).
 */
export const ColumnOpSchema = z
  .object({
    kind: z.literal("column"),
    sheetId: z.string().min(1),
    columnId: z.string().min(1),
    value: z.record(z.unknown()).nullable(),
    after: z.string().min(1).nullable().optional(),
    ...stamp,
  })
  .strict();
export type ColumnOp = z.infer<typeof ColumnOpSchema>;

/**
 * Share, update or stop sharing ONE PART of a scenario — Sequence 0.6.6's shared scenarios, wire
 * 1.4.0. Vendored field for field from Sequence's `ScenarioOpSchema`, `.strict()` and all.
 *
 * ⚠⚠ **A scenario travels in PARTS, and the LWW entity is `(sheetId, "scenario", scenarioId:part)`.**
 * Part 0 is the HEADER — name, note, columns, settings, patterns, `sharedBy` (the sharer's IDENTITY)
 * and the `rev` of every row part — and parts 1…n carry the rows. Each part is one value written
 * whole. A scenario is a copy of the programme, megabytes for a real one, and the room CLOSES a
 * connection over a 512 KiB frame (`maxPayload`), so Sequence cuts it into parts of at most 256 KiB
 * and a receiver shows a version only once the header and every part it names have arrived.
 *
 * ⚠ **`value` is passed through**, like a column's: the receiver parses it. `null` on the header
 * means the scenario is NO LONGER SHARED; `null` on a row part is a row part cleared (an unshare, or
 * a scenario that got shorter). Both are kept by the room as the winner — never a sweepable
 * tombstone — so an older share arriving late cannot bring a scenario back.
 *
 * ⚠ The server reads ONE field of a value, and only on a header: `sharedBy`, which `Room` checks
 * against the writer's identity (`not-sharer`). It decides nothing else from it.
 *
 * ⚠⚠ **No row and no column, and every row and column inside.** A scenario is a copy of the whole
 * schedule, so `Room` serves and accepts it only for a grant with rows ALL and columns ALL — a full
 * member — and withholds it whole from anybody narrowed on either axis (`Room.mayKnowScenarios`).
 *
 * ⚠ **Always in a frame of its own, after everything else, in both directions** — `resourceCalendar`'s
 * rule, and here also because two 256 KiB parts in one frame could pass the 512 KiB limit
 * (`sheetOpFrames` in `sync-core`).
 */
export const ScenarioOpSchema = z
  .object({
    kind: z.literal("scenario"),
    sheetId: z.string().min(1),
    scenarioId: z.string().min(1),
    part: z.number().int().nonnegative(),
    value: z.record(z.unknown()).nullable(),
    ...stamp,
  })
  .strict();
export type ScenarioOp = z.infer<typeof ScenarioOpSchema>;

export const SheetOpSchema = z.discriminatedUnion("kind", [
  CellOpSchema,
  RowOpSchema,
  RowDeleteOpSchema,
  ResourceCalendarOpSchema,
  RecurrenceOpSchema,
  ColumnOpSchema,
  ScenarioOpSchema,
]);
export type SheetOp = z.infer<typeof SheetOpSchema>;

/**
 * Where one person is working — `amalgative_manage` `spec.md` §13.3.
 *
 * ⚠ **This exists because `messages.ts`'s `Presence.cursor` is the wrong shape
 * for a sheet, and bending it would have been worse.** A markup lives at a canvas
 * point, so the editor's cursor is `{x, y}`. A cell lives at a row and a column,
 * and `sheetPermissions.ts` has to ask "may this reader see that ROW?" — which a
 * pair of numbers cannot be asked. So this sits BESIDE `cursor` as an optional
 * `sheet` key on `Presence`, on the same additive discipline that put `sheet` on
 * `RoomSnapshot` (`amalgative_manage` `plan.md` D6): the editor's shipping clients
 * are on `cursor` and were not on the diff.
 *
 * ⚠ **An anchor, never a range.** Manage's decision, and the reason is this file's
 * problem: a range spanning rows a reader may not see cannot be narrowed without
 * either drawing a highlight over nothing or revealing how far the sheet extends.
 *
 * ⚠ **All four combinations of `rowId`/`columnId` are legitimate, and that is
 * load-bearing rather than lax.** §13.3 requires every narrowed result to be a
 * state a reader already sees for innocent reasons: withholding a column leaves a
 * row alone, which is what a whole-row selection looks like, and withholding a row
 * leaves nothing, which is somebody who clicked away from the grid. If the schema
 * refused one of those, redaction would be the only thing that produced it — and
 * "that person is somewhere you may not look" is exactly the fact §14.2 exists not
 * to state. See `narrowSheetPresence`.
 *
 * ⚠ **No name and no colour.** `Presence` already carries both. A member with two
 * names is a member whose names can disagree.
 */
export const SheetPresenceSchema = z
  .object({
    sheetId: z.string().min(1),
    rowId: z.string().min(1).nullable().default(null),
    columnId: z.string().min(1).nullable().default(null),
    /**
     * Is this person typing into the anchor?
     *
     * ⚠ Advisory, never a lock — §13.3 keeps last-write-wins and an honest banner
     * over blocking. ⚠ It travels WITH the anchor: whatever narrowing withholds
     * takes this with it, or "somebody is typing on this row, in no cell you can
     * see" discloses the hidden column §14.2 promised not to mention.
     */
    editing: z.boolean().default(false),
  })
  .strict();
export type SheetPresence = z.infer<typeof SheetPresenceSchema>;

/**
 * The `LwwCollection` key for an op.
 *
 * ⚠ Kept identical to Manage's `entityKey`, including the separator. If the two
 * ever disagree, the same cell is two entities on the two sides and a write
 * that should have raced would apply twice.
 */
export function entityKey(op: SheetOp): { scope: string; id: string } {
  if (op.kind === "resourceCalendar") return { scope: op.sheetId, id: `resourceCalendar:${op.resourceId}` };
  if (op.kind === "recurrence") return { scope: op.sheetId, id: `recurrence:${op.rowId}` };
  if (op.kind === "column") return { scope: op.sheetId, id: `column:${op.columnId}` };
  if (op.kind === "scenario") return { scope: op.sheetId, id: `scenario:${op.scenarioId}:${op.part}` };
  return op.kind === "cell"
    ? { scope: op.sheetId, id: `${op.rowId}:${op.columnId}` }
    : { scope: op.sheetId, id: op.rowId };
}

/**
 * One sheet's live state, as the ops that won.
 *
 * ⚠ **Ops, not a reconstructed sheet.** The server does not know what a cell
 * VALUE means (see the header), so it cannot build a row object — and it must
 * not try. Handing back the winning op per entity keeps the passthrough
 * discipline intact and gives the client the Lamport stamp it needs to keep
 * racing correctly against a snapshot it has just loaded.
 *
 * ⚠ **`derivedColumnIds` is not a column list, and `columns` is not a type system.**
 * A sheet's columns are Sequence's — names, types, formats, formulas. Since wire
 * 1.3.0 their definitions travel as passthrough `column` ops (`columns` below), which
 * the server stores and narrows but never reads to decide anything. A5's gate is still
 * the set of **ids** the host declares the engine owns: the least the server can know
 * and still enforce A5. `docs/hosting.md` §2.3.
 */
export const SheetStateSchema = z
  .object({
    rows: z.array(RowOpSchema),
    cells: z.array(CellOpSchema),
    /**
     * The column ids this sheet's engine computes — A5's gate, as data.
     *
     * ⚠ **Ids, never types.** "This column is a currency rollup" would be a type
     * system on the wire; "the server refuses writes to these six ids" is a list.
     * The first needs a deploy whenever a column type gains a shape; the second
     * needs nothing.
     *
     * ⚠ **Narrowed to the reader's visible columns, like everything else here.** An
     * unfiltered list would enumerate the columns a dynamic-view recipient was not
     * shown — §14.2 promises they are never told what to ignore, and a six-column
     * view whose snapshot names twelve ids has told them.
     */
    derivedColumnIds: z.array(z.string()),
    /**
     * Each person's own calendar, as the winning `resourceCalendar` op per person — a `null`
     * value is a calendar that was REMOVED, kept so a joiner learns the removal too.
     *
     * ⚠ **Optional and additive** (wire 1.1.0): a snapshot persisted before it existed must
     * still load, and a sheet with no calendars gains no key. Sequence's welcome schema is not
     * `.strict()`, so a client that predates the kind drops the key rather than the frame.
     *
     * ⚠ **Present only for a reader who sees the whole sheet** (`Room.mayKnowCalendars`), for
     * the reason `ResourceCalendarOpSchema` gives.
     */
    calendars: z.array(ResourceCalendarOpSchema).optional(),
    /**
     * Each recurring task's pattern, as the winning `recurrence` op per summary row — a `null`
     * value is a task that stopped repeating, kept so a joiner learns that too.
     *
     * ⚠ **`calendars`' rules** (wire 1.2.0): optional and additive, absent when empty, and
     * Sequence's welcome schema reads it as `unknown[]` parsed entry by entry.
     *
     * ⚠ **Present only for a reader who sees the whole sheet** (`Room.mayKnowRecurrences`), and
     * only for a summary row that is live — a pattern follows its row, as a cell does.
     */
    recurrences: z.array(RecurrenceOpSchema).optional(),
    /**
     * Each column's shared definition, as the winning `column` op per column — a `null` value
     * is a column that was DELETED, kept so a joiner learns the delete and a late, older add
     * cannot bring it back.
     *
     * ⚠ **`calendars`' rules** (wire 1.3.0): optional and additive, absent when empty, and
     * Sequence's welcome schema reads it as `unknown[]` parsed entry by entry, BEFORE the rows
     * and cells.
     *
     * ⚠ **Narrowed on the column axis, like the cells** — a reader is served only the columns
     * their grant allows, a column-narrowed reader without `formula` and with `after` rewritten
     * (`Room.narrow`). The persisted copy is unfiltered.
     */
    columns: z.array(ColumnOpSchema).optional(),
    /**
     * The shared scenarios, as the winning `scenario` op per scenario PART — a `null` header is a
     * scenario that was UNSHARED, kept so a joiner learns it and an older share cannot bring it back.
     *
     * ⚠ **`calendars`' rules** (wire 1.4.0): optional and additive, absent when empty, and
     * Sequence's welcome schema reads it as `unknown[]` parsed entry by entry, AFTER the rows,
     * cells, calendars and patterns.
     *
     * ⚠ **Present only for a FULL member** (rows and columns both unrestricted —
     * `Room.mayKnowScenarios`): a scenario is a copy of every row and column. A welcome omits
     * cleared (`null`) row parts; the persisted copy keeps every winner.
     */
    scenarios: z.array(ScenarioOpSchema).optional(),
  })
  .strict();
export type SheetState = z.infer<typeof SheetStateSchema>;

/** Live sheet state per sheet id, for the sheets a reader may see. */
export const SheetSnapshotSchema = z.record(SheetStateSchema);
export type SheetSnapshot = z.infer<typeof SheetSnapshotSchema>;
