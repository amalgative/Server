/**
 * Vendored SHEET wire schema — KEEP IN SYNC WITH MANAGE.
 *
 * Source of truth is the client:
 *   amalgative_manage/src/model/wire.ts   (SheetOp, CellOp, RowOp, RowDeleteOp)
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

/** Mirrors `WIRE_SCHEMA_VERSION` in Manage. */
export const SHEET_SCHEMA_VERSION = "1.0.0";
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

export const SheetOpSchema = z.discriminatedUnion("kind", [
  CellOpSchema,
  RowOpSchema,
  RowDeleteOpSchema,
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
 * ⚠ **Still no column list, and `derivedColumnIds` is not one.** A sheet's columns
 * are Manage's — names, types, formats, formulas — and putting them on the wire
 * would invite the server to reason about types, which `SheetValueSchema` exists to
 * refuse. What the room holds is a set of **ids**: the columns the engine owns. It
 * is the least the server can know and still enforce A5, and it is deliberately not
 * enough to know what any of them ARE. `docs/hosting.md` §2.3.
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
  })
  .strict();
export type SheetState = z.infer<typeof SheetStateSchema>;

/** Live sheet state per sheet id, for the sheets a reader may see. */
export const SheetSnapshotSchema = z.record(SheetStateSchema);
export type SheetSnapshot = z.infer<typeof SheetSnapshotSchema>;
