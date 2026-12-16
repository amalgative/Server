/**
 * Vendored DRAFT wire schema — KEEP IN SYNC WITH DRAFT.
 *
 * Source of truth is the client:
 *   amalgative_draft/src/engine/version/versionLog.ts   (Delta, VersionMark)
 *   amalgative_draft/src/engine/version/merge.ts        (the merge this server never runs)
 *
 * The TENTH vendored coupling, and the third client product after the editor
 * (`markup.ts`) and Manage (`sheet.ts`). Same discipline as both: validate only the
 * invariants the server must agree about, and leave the payload alone.
 *
 * ⚠ **This line said "the EIGHTH", a number `vendorDrift.test.ts` had already given to
 * Build's `quantityLink`** — so two couplings carried it from the day this file
 * landed. The count lived in prose in three repos and one of them was behind; that is
 * what a number with no test attached does. It has one now, as coupling (10) there.
 *
 * ⚠⚠ **DRAFT IS NOT LWW, AND THAT IS THE WHOLE REASON THIS FILE EXISTS.** The
 * editor syncs markup on a fixed page, which is nearly conflict-free, so
 * last-writer-wins per id is honest there. Draft syncs GEOMETRY THAT OTHER GEOMETRY
 * DEPENDS ON — a dimension measures a line, a solid is extruded from a profile — so
 * two drafters at either end of one dependency is a real conflict rather than two
 * edits that commute. `spec.md` §18.3 says which cases merge and which must be shown
 * to a human, and **LWW would silently resolve, by timestamp, exactly the ones it
 * says must conflict.** So a Draft room APPENDS AND ORDERS; it never applies.
 *
 * ⚠⚠ **THE MERGE ENGINE RUNS ON THE CLIENT** (`amalgative_draft/spec.md` §18.5),
 * deliberately, and nothing in this repo should ever be tempted to help. A conflict
 * is resolved by a drafter looking at two versions of a wall and pointing at one —
 * which happens in a drawing, in front of somebody, and must work with no
 * connection. The server stores and distributes; it does not decide.
 *
 * ⚠ **This is also why Draft does NOT use `docs/VERSIONING.md`'s `revision.*`
 * family.** That design deliberately rejects branching and merge — correctly, for a
 * PDF drawing set issued as Rev A, Rev B. Draft's §18 is built on both. They are two
 * different features that share a word, and folding them together would give the
 * server two disagreeing answers to "what is a version".
 */

import { z } from "zod";

/**
 * Mirrors Draft's own versioning schema version. Bumped on the same rule as the others.
 *
 * ⚠⚠ **1.3.0 adds a table row's own HANDLE, `ref`** — and it is the FOURTH time this
 * schema has silently rejected a field Draft had already started sending. `ref` landed
 * on Draft's `TableRecord` with §9's sheets and was set by all four layout commands
 * (`layoutCommands.ts` — add, delete, rename, page setup), so **every sheet operation
 * produced a push this server dropped whole**, and any geometry batched with it went
 * too. Measured rather than supposed: a real `AddLayoutCommand` delta, taken from a
 * real `CommandSession`, parsed against `DraftPushSchema` and answered with
 * `Unrecognized key(s) in object: 'ref'`.
 *
 * ⚠⚠ **The version stamps were EQUAL across the seam while this was broken** — both
 * repos said `1.2.0`. That is why `vendorDrift.test.ts`'s coupling (10) compares the
 * two FIELD SETS and treats the stamp as the weakest of its checks: a guard that
 * matched the literals would have been green on this defect for as long as it existed.
 *
 * ⚠⚠ **1.4.0 REMOVES the id `range` from `draftIds`, and is the first entry here that
 * takes something away.** Every version above it adds a field, and each one broke
 * against an older peer because `DraftDeltaSchema` is `.strict()`. **This one breaks
 * against nobody, in either direction** — and that is bought, not luck: Draft's
 * reader stopped REQUIRING the field in a separate, earlier release, and an unknown
 * `count` on `draftIdReq` is stripped rather than refused because that schema is a
 * plain `z.object`.
 *
 * ⚠ **Removing a field is the direction with the nastier failure**, which is why the
 * ordering is recorded rather than assumed. There is no schema version on any Draft
 * frame in either direction — this number is a marker between two repos and reaches
 * no runtime — so a server that dropped `range` while clients still insisted on it
 * would have every one of them silently discard the identity frame and take **no
 * author tag at all**, which is the id collision tags exist to prevent, handed back
 * by an upgrade. **Readers first, then writers**, whenever a field leaves.
 *
 * ⚠ **1.2.0 adds the SPACE a step happened in** — a Draft layout id, or absent for
 * model space. Additive and optional like the field before it, and for a sharper
 * reason: without it every edit a drafter makes on a SHEET is rejected whole, since
 * this schema is `.strict()`. Paper space is not an edge case in a CAD drawing.
 *
 * ⚠ **1.1.0 adds the NAME-TABLE half of a delta.** Additive and optional, so a 1.0.0
 * client pushes deltas a 1.1.0 server still accepts — but the reverse was not true,
 * and that was a live defect rather than a compatibility nicety: `DraftDeltaSchema`
 * is `.strict()`, so a delta carrying `tables` failed validation, and an invalid
 * frame is answered with `bad_message` and dropped WHOLE. A drafter renaming a layer
 * lost the entity half of that push too.
 */
export const DRAFT_SCHEMA_VERSION = "1.4.0";
export const DRAFT_SCHEMA_MAJOR = 1;

/**
 * One entity, as Draft records it.
 *
 * ⚠⚠ **`id` IS THE ONLY REQUIRED FIELD, and that is the seam.** Draft's entity union
 * is lines, arcs, splines, ellipses, hatches, dimensions, blocks, solids, tables,
 * viewports and more, each with its own geometry — and `.amdr` stores them as opaque
 * JSON for the same reason this schema does. **A server that understood a Draft
 * entity would need a deploy every time Draft added an entity type**, which is
 * precisely the coupling `markup.ts` and `sheet.ts` were both written to avoid.
 *
 * The server needs `id` because ordering and dedup are keyed by nothing else. It
 * needs no other field, and must not grow one — if a future gate here wants to read
 * geometry, that gate belongs on the client.
 */
export const DraftEntitySchema = z.object({ id: z.string().min(1) }).passthrough();
export type DraftEntity = z.infer<typeof DraftEntitySchema>;

/**
 * One row of a NAMED TABLE — a layer, a text style, a dimension style, a block.
 *
 * ⚠⚠ **`name` is the identity, not a handle, and the server stores it that way
 * without ever comparing two.** `spec.md` §18.3: two drafters who both add a layer
 * called `WALLS` have added ONE layer, so the merge that decides this is keyed on
 * (kind, name). That merge runs on the CLIENT. What the server needs is only that
 * the field survives the round trip unaltered.
 *
 * ⚠ **`kind` is a free string here, deliberately, where Draft has a four-member
 * union.** Draft adding a fifth named table must not require a server deploy — the
 * same reason `DraftEntitySchema` requires nothing but `id`. A server that validated
 * the set would reject a drawing it has no opinion about.
 *
 * ⚠ **`value` excludes the name and the id**, which is Draft's rule (`tableRowOf`)
 * and is mirrored rather than re-derived: renaming a row is a change of KEY, not a
 * `name` property edit, because a rename migrates every reference to the old name.
 */
export const DraftTableRecordSchema = z
  .object({
    kind: z.string().min(1),
    name: z.string().min(1),
    value: z.record(z.unknown()),
    /**
     * The row's own handle, when it has one that is NOT its name — a Draft layout id.
     *
     * ⚠⚠ **OUTSIDE `value`, and this server must keep it there.** Draft merges table
     * rows by NAME and compares `value` alone (`versionLog.ts`): two drafters who both
     * add a sheet called "Plan" have added ONE sheet, and each minted their own
     * `layout:N` for it. Folded into `value` that becomes a property conflict on a
     * field nobody set. Restoring needs it — entity deltas name the space they
     * happened in by this handle — and merging must never see it. Both facts are
     * Draft's; **all this server has to do is carry it back unaltered**, which is the
     * same contract as `kind`, `name` and every byte of `value`.
     *
     * ⚠ **Absent for every table kind whose id IS its name** — layers, text styles,
     * dimension styles, blocks. Only a layout carries one, so requiring it would
     * reject every other row.
     *
     * ⚠ **Opaque, like `space` and like an entity's payload.** A Draft id in a Draft
     * namespace; a server that validated its shape would need a deploy the day Draft
     * changed how it spells a handle.
     */
    ref: z.string().min(1).optional(),
  })
  .strict();
export type DraftTableRecord = z.infer<typeof DraftTableRecordSchema>;

/**
 * One recorded step — what a command replaced, with what.
 *
 * ⚠ **This is a record of what a command DID, never the command itself**, and
 * Draft's `plan.md` 7.1 turns on the distinction: replaying `FILLET r=5` on a build
 * whose fillet rule changed gives different geometry, but re-applying a recorded
 * before/after cannot. **A log of invocations would be fragile and this is not one.**
 * So there is no `command` field here and there must never be one.
 *
 * Ids present in `before` and absent from `after` were DELETED; ids only in `after`
 * were CREATED. That convention is Draft's and this schema does not re-state it as
 * structure, because a server that enforced it would be reasoning about geometry.
 */
export const DraftDeltaSchema = z
  .object({
    /** The command's own label, as Draft's history panel shows it. */
    label: z.string(),
    /** Epoch ms, from the client that made the edit. Not an ordering key — `seq` is. */
    time: z.number().int().nonnegative(),
    /** Draft's author tag (§18.2). May be empty for an unscoped drawing. */
    author: z.string(),
    before: z.array(DraftEntitySchema),
    after: z.array(DraftEntitySchema),
    /**
     * The NAME-TABLE half of the same step (§18.3), when there is one.
     *
     * ⚠⚠ **A layer is not an entity, which is why this is a second array rather than
     * more ids in `before`/`after`.** Entities are keyed by handle and name-table
     * rows by NAME; folding them together would put two id namespaces in one array
     * and invite exactly the by-handle merge §18.3 rules out.
     *
     * ⚠ **Optional, and absent means "this step touched no table"** — not "unknown".
     * Most steps are geometry and carry nothing here, so requiring it would put an
     * empty pair on every delta a drawing ever records.
     *
     * ⚠ **A step may carry ONLY this half.** Renaming a layer touches no entity at
     * all, and a schema that demanded a non-empty `before`/`after` would have made
     * renames unpushable — which is the shape of the bug this field is fixing.
     */
    tables: z
      .object({
        before: z.array(DraftTableRecordSchema),
        after: z.array(DraftTableRecordSchema),
      })
      .strict()
      .optional(),
    /**
     * Which SPACE the step happened in — a Draft layout id (`spec.md` §9).
     *
     * ⚠⚠ **Absent means MODEL space**, which is what every delta written before this
     * field existed meant, so this is purely additive. The server does not interpret
     * it any more than it interprets an entity: it is a Draft id in a Draft
     * namespace, and a server that validated the set of spaces would need a deploy
     * every time somebody added a sheet.
     *
     * ⚠ **On the delta, not on the entity**, mirroring the client: a command runs in
     * one space, so this is one fact per step rather than one per entity — and an
     * entity carrying its own space would be a second source of truth about where it
     * lives.
     */
    space: z.string().min(1).optional(),
  })
  .strict();
export type DraftDelta = z.infer<typeof DraftDeltaSchema>;

/**
 * A delta once the room has ordered it.
 *
 * ⚠ **`seq` is assigned by the SERVER, per branch, and a client's value is ignored.**
 * Ordering two drafters' work is the one thing the server is actually for here, and
 * a client-supplied sequence is a client deciding what happened first. It is
 * per-branch rather than per-room because a branch is a chain and `since` is a
 * position in one.
 */
export const DraftLogEntrySchema = z
  .object({
    seq: z.number().int().positive(),
    branch: z.string().min(1),
    delta: DraftDeltaSchema,
    /** Which connection pushed it — attribution, and how a pusher skips its own echo. */
    clientId: z.string().min(1),
  })
  .strict();
export type DraftLogEntry = z.infer<typeof DraftLogEntrySchema>;

/** The trunk every drawing starts on. A branch is a name for a chain (`plan.md` 7.2a). */
export const DRAFT_TRUNK = "main";

/**
 * A divergent chain from a named point.
 *
 * ⚠ **The server knows a branch's NAME and FORK POINT and nothing else.** That is
 * exactly enough to answer "give me this branch's deltas since the fork", which is
 * what a client needs to merge — and it is deliberately not enough to merge with, so
 * the temptation does not arise. There is no merge-base computation here, no
 * three-way anything, and no notion of a branch being ahead or behind.
 */
export const DraftBranchSchema = z
  .object({
    name: z.string().min(1),
    /** The branch this diverged from. `null` only for the trunk. */
    from: z.string().min(1).nullable(),
    /**
     * How much of the parent's history this branch inherits. 0 means "from the
     * beginning of the parent".
     *
     * ⚠⚠ **NOT the parent's `seq`, which is what this said and what the validation
     * believed.** It is Draft's `BranchRecord.forkAt`, a position in the parent's
     * EFFECTIVE chain — everything the parent itself inherits, plus its own deltas.
     * The two are the same number only on the trunk, which inherits nothing; for any
     * other parent a `seq` is smaller, and comparing the two refused every branch cut
     * from a branch as `bad-fork`. See `DraftLog.effectiveLength`.
     */
    forkSeq: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    author: z.string(),
  })
  .strict();
export type DraftBranch = z.infer<typeof DraftBranchSchema>;

/**
 * An AUTHOR TAG, the prefix Draft puts on every id it mints — `k7` in `k7-2A`.
 *
 * ⚠⚠ **This, not the range above, is what actually stops two drafters minting one
 * handle**, and the distinction was got wrong first time. `k7-2A` and `m3-2A` are
 * different strings, so two clients with different tags can number independently
 * and never collide. §18.5's real worry is its own sentence: *"a tag a client picks
 * for itself can collide with one another client picked"* — which a server handing
 * them out cannot.
 *
 * ⚠⚠ **A RANGE WAS TRIED ALONGSIDE IT AND IS GONE, 2026-08-05.** `draftIds` also
 * carried a lease of ordinals, justified as *"the backstop for an UNSCOPED drawing,
 * which has no tag to be unique with"*. Two things killed it. The client received it
 * and never read it — `onIdentity` took `(tag, range)` and dropped the second — and
 * Draft now mints a tag in `createDrawing`, so **there is no unscoped drawing for a
 * backstop to protect**; a drawing saved before that has ids already minted, which
 * no range can repair either.
 *
 * ⚠ The observation the range was built on is still TRUE and is simply not a problem:
 * `Drawing.restoreHandles` advances its counter to the highest ordinal in the file
 * **including other authors'**, so a client that pulls a peer's `k7-64` is pushed
 * past ordinal 64 itself. With a tag that is harmless — `k7-65` and `m3-65` are
 * different strings — which is the point. A range would have made the ordinals
 * disjoint too, and disjoint ordinals were never what was needed.
 *
 * ⚠ **The alphabet is Draft's, not this repo's.** `isAuthorTag` there is
 * `/^[a-z0-9]{2,8}$/`, and a tag with a `-` in it would make Draft parse half of
 * itself as the sequence — a collision that looks like a valid id. Mirrored here so
 * the server cannot mint something its client will refuse.
 */
export const DRAFT_TAG_PATTERN = /^[a-z0-9]{2,8}$/;
export const DraftTagSchema = z.string().regex(DRAFT_TAG_PATTERN);

/**
 * The nth tag, base-36 and at least two characters.
 *
 * ⚠ **Derived from a counter rather than from the identity** (a hash of an email,
 * say). A hash can collide, and two drafters sharing a tag is precisely the failure
 * this exists to remove — a counter cannot, and the map that records the assignment
 * is persisted anyway.
 */
export function draftTagAt(n: number): string {
  return n.toString(36).padStart(2, "0");
}

/** What a Draft room persists. Append-only; see `DraftSnapshotSchema`'s note. */
export const DraftSnapshotSchema = z.object({
  branches: z.array(DraftBranchSchema).default([]),
  /**
   * identity → the tag it was given.
   *
   * ⚠ **Stable, and persisted for that reason.** A drafter who rejoins tomorrow must
   * get the tag they minted yesterday's ids under: a new one each session would not
   * collide, but it would scatter one person's work across several author tags and
   * make "who minted this handle" — the question §18.2 added tags to answer —
   * unanswerable.
   */
  tags: z.record(DraftTagSchema).default({}),
  /**
   * Next unassigned tag ordinal. Never reused.
   *
   * ⚠ **Persisted, and written BEFORE the tag it mints is returned** — not at
   * eviction. A counter riding only the room snapshot winds back after an ungraceful
   * crash and hands a tag already minted for one drafter to another, which is two
   * people sharing an id scope: exactly what tags exist to prevent, arriving by the
   * back door. `Room.grantDraftIdentity` fires `onDraftState` synchronously for this.
   *
   * ⚠ It used to sit beside `nextId`, which carried that reasoning in its own note
   * and is now deleted. The reasoning belongs to the counter that is left.
   */
  nextTag: z.number().int().nonnegative().default(0),
});
export type DraftSnapshot = z.infer<typeof DraftSnapshotSchema>;

/** Server-stored compacted VCOMPACT snapshot for fast Draft catch-up above a branch `seq`. */
export const DraftCheckpointSchema = z
  .object({
    branch: z.string().min(1),
    seq: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    createdBy: z.string().min(1),
    snapshot: z.record(z.unknown()),
  })
  .strict();
export type DraftCheckpoint = z.infer<typeof DraftCheckpointSchema>;
