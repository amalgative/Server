/**
 * §13.4's history — the SIXTH vendored schema, and the one `../CLAUDE.md` said not
 * to create until its half was actually being built.
 *
 * Vendored from `amalgative_manage/src/model/history.ts`, on the discipline the
 * other five follow: validate the invariants, pass the type-specific payload
 * through untouched. A cell's `before`/`after` are `unknown` here for exactly the
 * reason `sheet.ts` passes a cell VALUE through — this repo has never parsed a cell
 * and must not learn to.
 *
 * ## ⚠ Which side owns WHAT, because this coupling is not like the others
 *
 * **Manage owns the SHAPE. This repo owns the CONTENT.** The five existing
 * couplings are all "the product authors, the server validates or resolves"; here
 * the server is the *author* of entries — `plan.md` D16 makes it authoritative,
 * because an audit trail its subject can edit is not one. So a change to the shape
 * still starts in Manage and arrives here afterwards, while the entries themselves
 * are minted here and Manage merely displays them. **Getting that backwards means
 * either a client writing its own audit record, or a schema drifting server-first
 * away from the product that renders it.**
 *
 * ## ⚠⚠ The property this file exists to make possible
 *
 * **History is a SECOND PATH TO THE SAME CELL VALUES.** An entry carries the value
 * before a change and the value after it, so a reader who may not see a row must
 * not see its history — otherwise §14.2's narrowing is a front door beside an open
 * window, and a subcontractor reconstructs the whole programme one entry at a time.
 * **`narrowHistory` is the only way entries should ever reach a socket** — and it
 * lives in `sheetPermissions.ts`, not here, because that module states it is the
 * ONE narrowing site and a second one is how two filters start disagreeing.
 */

import { z } from "zod";

/** Bump the MAJOR when the meaning of a stored entry changes incompatibly. */
export const HISTORY_SCHEMA_VERSION = "1.0.0";

export const HistoryKindSchema = z.enum(["cell", "row", "rowDelete"]);
export type HistoryKind = z.infer<typeof HistoryKindSchema>;

export const HistoryEntrySchema = z
  .object({
    id: z.string().min(1),
    sheetId: z.string().min(1),
    /** Epoch ms. ⚠ Stamped by the SERVER — see `recordHistory`. */
    at: z.number().int().nonnegative(),
    /**
     * Who, as they were known at the time.
     *
     * ⚠ **`null` means nobody was identified, and it is NOT "unknown user".** ⚠ And
     * a non-null name is worth exactly what the deployment's identity is worth: on
     * self-hosted `hello.identity` is client-declared, so this is a claim. Every
     * surface that renders it must say so — `amalgative_manage`'s `authorIsProven`
     * is the client-side half of the same warning.
     */
    author: z.string().nullable(),
    kind: HistoryKindSchema,
    rowId: z.string().min(1),
    columnId: z.string().optional(),
    /**
     * ⚠ **`unknown`, passed through and never interpreted** — the same discipline
     * `sheet.ts` applies to a cell value. This repo does not know what a duration
     * or a contact is, and a history that tried to would be a second, worse copy of
     * Manage's column model.
     */
    before: z.unknown().optional(),
    after: z.unknown().optional(),
  })
  .strict();
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;
