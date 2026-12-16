/**
 * Vendored COMMENT wire schema — KEEP IN SYNC WITH MANAGE. The SEVENTH coupling.
 *
 * Source of truth is the client:
 *   amalgative_manage/src/model/commentWire.ts   (CommentOp, commentEntityKey)
 *
 * Same discipline as `sheet.ts`, and the same direction as it: **Manage authors,
 * this repo validates.** Check the invariants the server must agree about — an op
 * names a comment and carries a Lamport stamp — and leave the BODY alone. A server
 * that parsed comment bodies would be one feature request away from indexing what
 * people said to each other.
 *
 * `COMMENT_SCHEMA_VERSION` mirrors Manage's `COMMENT_WIRE_SCHEMA_VERSION` and is
 * bumped on the same rule: when a change would make an old and a new client disagree
 * about what an op MEANS, never for a passthrough body.
 *
 * ⚠ **Its own version, deliberately NOT `SHEET_SCHEMA_VERSION`.** A build may
 * understand sheet ops and not comment ops — which is exactly the state of the world
 * between this file landing and Manage starting to emit. Folding the two together
 * would lock clients out over a feature they do not use, the mistake the workspace
 * `CLAUDE.md` already records against the handshake's markup gate.
 *
 * ## ⚠⚠ The merge model is Manage's D18, and it is why this is not one op
 *
 * A comment is not a cell. §13.1 gives it edit, resolve/unresolve, react and delete,
 * and last-writer-wins over the whole object loses every concurrent PAIR of those.
 * D18's answer is not a cleverer merge but a finer ENTITY KEY, so each op names the
 * smallest thing it changes. **Do not "simplify" these five ops into one**; the
 * separation IS the conflict resolution.
 *
 * ⚠⚠ **`commentEntityKey` is duplicated here and must stay BYTE-IDENTICAL to
 * Manage's, separators included** — the warning this repo already carries for
 * `sheet.ts`'s `entityKey`, and the failure is the same: diverge, and the same
 * reaction becomes two entities across the boundary, so a toggle that should have
 * raced applies twice.
 *
 * ⚠ **A reaction is keyed by emoji AND actor.** That is the load-bearing part. It is
 * what makes two people reacting concurrently not a conflict at all, and widening it
 * to one key per comment silently loses reactions.
 *
 * ⚠ **What this file does NOT do is enforce §13.1's edit-own/delete-own.** That
 * needs the room to hold each comment's author, which is a `Room` change, not a
 * schema one — the same shape as the A5 gap `sheet.ts` records. Manage refuses those
 * ops client-side (`validateCommentOp`), and invariant 6 says a client-side check is
 * not enforcement. **Until the room asks the same question, do not read this schema
 * as permission to accept anything.**
 */

import { z } from "zod";

/** Mirrors `COMMENT_WIRE_SCHEMA_VERSION` in Manage. */
export const COMMENT_SCHEMA_VERSION = "1.0.0";
export const COMMENT_SCHEMA_MAJOR = 1;

const base = { commentId: z.string().min(1), stamp: z.object({
  ts: z.number().int().nonnegative(),
  author: z.string().min(1),
}) };

/** A new comment or a reply. ⚠ `body` is passed through; the server never reads it. */
export const CommentPostOpSchema = z
  .object({
    kind: z.literal("post"),
    ...base,
    /** The row, or `null` for §13.1's sheet-level conversation. ⚠ `null` is a real value. */
    rowId: z.string().min(1).nullable(),
    parentId: z.string().min(1).nullable().default(null),
    author: z.string().min(1),
    at: z.number().int().nonnegative(),
    body: z.string(),
  })
  .strict();

export const CommentEditOpSchema = z
  .object({
    kind: z.literal("edit"),
    ...base,
    body: z.string(),
    editedAt: z.number().int().nonnegative(),
  })
  .strict();

export const CommentResolveOpSchema = z
  .object({
    kind: z.literal("resolve"),
    ...base,
    resolved: z.boolean(),
    at: z.number().int().nonnegative(),
    by: z.string().min(1),
  })
  .strict();

export const CommentReactOpSchema = z
  .object({
    kind: z.literal("react"),
    ...base,
    emoji: z.string().min(1),
    actor: z.string().min(1),
    /** ⚠ On or off, not a toggle — a replayed toggle flips, which is not idempotent. */
    on: z.boolean(),
  })
  .strict();

export const CommentDeleteOpSchema = z
  .object({ kind: z.literal("delete"), ...base, at: z.number().int().nonnegative() })
  .strict();

export const CommentOpSchema = z.discriminatedUnion("kind", [
  CommentPostOpSchema,
  CommentEditOpSchema,
  CommentResolveOpSchema,
  CommentReactOpSchema,
  CommentDeleteOpSchema,
]);
export type CommentOp = z.infer<typeof CommentOpSchema>;
/** ⚠ The one op that carries a comment's IDENTITY — its row, author and time. */
export type CommentPostOp = z.infer<typeof CommentPostOpSchema>;

/**
 * The LWW entity key for a comment op.
 *
 * ⚠⚠ Byte-identical to Manage's `commentEntityKey`. See the header.
 */
export function commentEntityKey(sheetId: string, op: CommentOp): { scope: string; id: string } {
  switch (op.kind) {
    case "post":
    case "edit":
      // ⚠ The SAME entity on purpose: an edit supersedes the posted body, and a
      // separate key would let a replayed post overwrite a newer edit.
      return { scope: sheetId, id: op.commentId };
    case "resolve":
      return { scope: sheetId, id: `${op.commentId}:resolved` };
    case "react":
      return { scope: sheetId, id: `${op.commentId}:reaction:${op.emoji}:${op.actor}` };
    case "delete":
      return { scope: sheetId, id: `${op.commentId}:deleted` };
  }
}

/**
 * Which row an op is ABOUT, for §14.2's narrowing — or `null` for the sheet thread.
 *
 * ⚠⚠ **Only `post` carries a row, and that is a real problem for narrowing, stated
 * here rather than discovered later.** An `edit` / `react` / `resolve` / `delete`
 * names a comment id and nothing else, so the server cannot tell which row it
 * belongs to without holding the original post. **A room that narrows comments must
 * therefore track comment id → row id as posts arrive**, exactly as `narrowHistory`
 * needs a row per entry.
 *
 * ⚠ Returning `undefined` means "cannot be decided from this op alone" — which a
 * narrowing caller must treat as **withhold**, not as allow. Fail closed: a comment
 * whose row is unknown is a comment that might be on a row this reader cannot see,
 * and §14.2 withholds row existence itself.
 */
export function commentOpRowId(op: CommentOp): string | null | undefined {
  return op.kind === "post" ? op.rowId : undefined;
}
