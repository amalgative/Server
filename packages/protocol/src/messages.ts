/**
 * The WebSocket wire protocol between an Amalgative Editor client and a room
 * host (self-hosted server OR a cloud session-server — identical protocol).
 *
 * A room id is scoped:
 *   `doc:<projectId>/<docId>`   — one document's markups + layers + page order
 *   `project:<projectId>`       — a workspace: membership + doc registry + presence
 *
 * Transport note: the editor runs in a Tauri webview, which cannot HOST a
 * socket but can dial one OUT — exactly like the MCP bridge
 * (amalgative_editor_2/mcp-server/server.mjs). So the client always connects to
 * the server, never the reverse.
 *
 * Every frame is JSON with a `t` discriminator. Ops + presence are batched.
 */
import { z } from "zod";
import { MarkupOpSchema } from "./ops.ts";
import { MarkupSchema, LayerSchema, PageOpSchema, SCHEMA_VERSION } from "./markup.ts";
import { SHEET_SCHEMA_VERSION, SheetOpSchema, SheetPresenceSchema, SheetSnapshotSchema } from "./sheet.ts";
import { HistoryEntrySchema } from "./history.ts";
import { CommentOpSchema, CommentPostOpSchema } from "./comment.ts";
import {
  DRAFT_SCHEMA_VERSION,
  DraftBranchSchema,
  DraftDeltaSchema,
  DraftLogEntrySchema,
  DraftTagSchema,
} from "./draft.ts";
import { HuddleStateFrameSchema, RoomStateFrameSchema } from "./huddle.ts";
import { CHAT_BODY_MAX, ChatMessageSchema } from "./chat.ts";

export const PROTOCOL_VERSION = 1;

/** Client products sharing this collaboration server. */
export const ClientProductSchema = z.enum(["redline", "draft", "sequence"]);
export type ClientProduct = z.infer<typeof ClientProductSchema>;

/** Per-product wire schema versions keyed by client product. */
export const PRODUCT_SCHEMA_VERSIONS: Readonly<Record<ClientProduct, string>> = {
  redline: SCHEMA_VERSION,
  draft: DRAFT_SCHEMA_VERSION,
  sequence: SHEET_SCHEMA_VERSION,
};

/** A room id and its parsed scope. */
export const RoomScopeSchema = z.enum(["doc", "project"]);
export type RoomScope = z.infer<typeof RoomScopeSchema>;

/**
 * Ephemeral presence for one member — never persisted.
 *
 * ⚠ **"Broadcast as-is" is no longer true, and that was a security bug waiting
 * for Manage.** In a SHEET room the roster is narrowed per reader before it is
 * sent (`Room.rosterFor`) on two axes, both of which come from `amalgative_manage`
 * §14.2: a dynamic-view recipient is shown nobody but themselves, and everyone
 * else's `sheet` anchor is narrowed to rows and columns this reader may see. A doc
 * room is unaffected — see `rosterFor`.
 *
 * ⚠ **`page`/`cursor`/`selection` are the EDITOR's shape and `sheet` is Manage's.
 * They coexist rather than replace.** A markup lives at a canvas point; a cell
 * lives at a row and a column. There is no honest conversion, and `filterPresence`
 * cannot ask a pair of numbers which row it is on.
 */
export const PresenceSchema = z.object({
  name: z.string(),
  color: z.string(),
  page: z.number().int().nonnegative().optional(),
  cursor: z.object({ x: z.number(), y: z.number() }).optional(),
  selection: z.array(z.string()).optional(),
  /** Manage's sheet anchor (§13.3). Absent for an editor client. */
  sheet: SheetPresenceSchema.optional(),
});
export type Presence = z.infer<typeof PresenceSchema>;

/** A member as seen by everyone else in the room roster. */
export const MemberSchema = z.object({
  clientId: z.string(),
  presence: PresenceSchema,
});
export type Member = z.infer<typeof MemberSchema>;

/** Access role (self-hosted membership + future cloud org roles). */
export const RoleSchema = z.enum(["owner", "editor", "commenter", "viewer"]);
export type Role = z.infer<typeof RoleSchema>;

/** May a role mutate the scene? (viewer/commenter are read-only for markups). */
export function canWrite(role: Role): boolean {
  return role === "owner" || role === "editor";
}

// ── Client → Server ─────────────────────────────────────────────────────────

/** Join a room. `token` is the license/seat/room-code credential (see licensing);
 *  `since` is the last server `clock` this client saw, for gap replay on reconnect. */
export const HelloSchema = z.object({
  t: z.literal("hello"),
  protocol: z.number().int(),
  schemaVersion: z.string(),
  room: z.string().min(1),
  clientId: z.string().min(1),
  token: z.string(),
  presence: PresenceSchema,
  since: z.number().int().nonnegative().optional(),
  /** Stable user identity (e.g. the licensed email) for membership/roles.
   *  Optional/back-compat; self-hosted allowlist mode requires it. */
  identity: z.string().optional(),
  /** Client product identifier so Draft/Sequence evolve independently of Redline's markup major. */
  product: ClientProductSchema.optional(),
  /** Product-specific wire schema version checked when `product` is present. */
  productSchemaVersion: z.string().min(1).optional(),
});

export const OpMsgSchema = z.object({
  t: z.literal("op"),
  ops: z.array(MarkupOpSchema).min(1),
});

export const PresenceMsgSchema = z.object({
  t: z.literal("presence"),
  presence: PresenceSchema,
});

export const PingSchema = z.object({ t: z.literal("ping") });

/**
 * Manage's sheet ops, client → server — `amalgative_manage` ROADMAP 4.1/4.3.
 *
 * ⚠ **Its own frame, so an editor server-side handler never sees one and an editor
 * CLIENT never sends one.** Same reason `sheetOp` is its own broadcast: the
 * discriminator does the product separation, rather than a flag inside `op` that
 * every handler would have to remember to check.
 *
 * ⚠ **No grant on the wire, and that is the security model.** The room evaluates
 * the sender's grant from what the host issued at join (`Room.sheetGrantOf`), never
 * from anything the client says about itself. A `grant` field here would be a
 * permission the client could forge.
 */
export const SheetOpMsgSchema = z.object({
  t: z.literal("sheetOp"),
  ops: z.array(SheetOpSchema).min(1),
});

/**
 * Which of a sheet's columns the ENGINE owns — `amalgative_manage` A5's list, sent
 * by a client because it is the only party that knows.
 *
 * ⚠ **This is a deliberate, recorded reduction in A5's strength, decided
 * 2026-07-30.** `docs/hosting.md` §2.3 says the HOST declares this list precisely so
 * a client cannot lie about it — and then no host could, because the server has
 * never known a sheet's columns: a column is structure, the wire carries cell and
 * row ops, and `Room` holds neither. The gate was therefore refusing **every** cell
 * op in production (`columns-undeclared`) while row ops sailed through, which is a
 * worse failure than the one the strictness was buying.
 *
 * ⚠ **The room accepts it only from a connection whose grant can WRITE**, and
 * ignores it otherwise. So A5 becomes "the server enforces what an editor told it"
 * rather than "the server enforces": a buggy or hostile editor client can declare
 * nothing and then write engine-owned cells. Manage refuses those client-side
 * (`validateCellOp`) and the diff skips them, so this thins defence-in-depth rather
 * than removing the defence.
 *
 * ⚠ **It is not permission.** Nothing here decides what a reader may SEE — that is
 * the `Grant`, which no client can influence. This only says which columns are
 * derived, and the worst a lie achieves is writing a value the recipient's own
 * engine will recompute away.
 */
export const SheetColumnsMsgSchema = z.object({
  t: z.literal("sheetColumns"),
  sheetId: z.string().min(1),
  /** ⚠ An IDS list, never types — A15 keeps cell content out of this repo. */
  derivedColumnIds: z.array(z.string()),
});

/**
 * Ask for §13.4's history — `amalgative_manage` D16.
 *
 * ⚠ **A REQUEST, not a subscription.** History is read when somebody opens a row's
 * activity log, not streamed: a room that pushed every entry to every member would
 * send each of them the whole record of everything they may see, continuously, for
 * a panel almost nobody has open. New entries already reach a client as ops.
 *
 * ⚠ **`limit` is CLAMPED server-side.** A client naming its own page size is a
 * client naming how much memory the server spends on it.
 */
export const SheetHistoryReqSchema = z.object({
  t: z.literal("sheetHistoryReq"),
  sheetId: z.string().min(1),
  limit: z.number().int().positive().optional(),
});

/**
 * §13.1's comment ops from a client — `amalgative_manage` D18.
 *
 * ⚠ **Its own frame, not folded into `sheetOp`.** A comment is not a sheet op: it is
 * a different LWW keyspace, a different permission question (row axis only, no
 * column), and a different narrowing path. Sharing the frame would mean one handler
 * branching on the payload, and the branch that matters — ownership — would sit
 * inside a function whose name says nothing about it.
 *
 * ⚠ Like `sheetOp`, there is deliberately **no `grant` field**: the sender's rights
 * come from what the host issued at join, never from anything the client says about
 * itself.
 */
export const CommentOpMsgSchema = z.object({
  t: z.literal("commentOp"),
  ops: z.array(CommentOpSchema).min(1),
});

/**
 * Draft's deltas, client → server — `amalgative_draft` spec.md §18.5, plan.md 7.2c.
 *
 * ⚠ **Its own frame, like `sheetOp` and for the same reason**: the discriminator does
 * the product separation, so an editor client that has never heard of Draft ignores
 * it by construction and `OpMsgSchema` keeps validating exactly what it always did.
 *
 * ⚠⚠ **A PUSH IS AN APPEND, AND IT CANNOT CONFLICT.** This is the shape §18.4
 * requires: a push that "loses" must come back to the drafter as a MERGE they resolve
 * locally, never as an error. Because the server only ever appends to a branch, a
 * push always succeeds — divergence is discovered when the client PULLS the other
 * chain and runs its own merge engine. **The absence of a rejection path here is the
 * design, not an omission.**
 *
 * ⚠ **`seq` is not on the wire.** Clients do not number their own deltas; see
 * `DraftLogEntrySchema`.
 */
export const DraftPushSchema = z.object({
  t: z.literal("draftPush"),
  branch: z.string().min(1),
  deltas: z.array(DraftDeltaSchema).min(1),
});

/**
 * Ask for a branch's deltas after a position — the other half of a merge.
 *
 * ⚠ **A REQUEST, not a subscription**, like `sheetHistoryReq`: a client already
 * receives live deltas for the branch it is on as they happen. This is for catching
 * up after a disconnection, and for reading the OTHER branch when merging — which a
 * client is not joined to and must not be streamed.
 *
 * ⚠ **`limit` is CLAMPED server-side.** A client naming its own page size is a client
 * naming how much memory the server spends on it.
 */
export const DraftPullSchema = z.object({
  t: z.literal("draftPull"),
  branch: z.string().min(1),
  /** Last `seq` this client holds on that branch. 0 asks from the fork. */
  since: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().optional(),
});

/** Create a divergent chain from a named point (`plan.md` 7.2a). */
export const DraftBranchMsgSchema = z.object({
  t: z.literal("draftBranch"),
  name: z.string().min(1),
  from: z.string().min(1),
  /** The parent's `seq` to fork at. 0 forks from the parent's beginning. */
  forkSeq: z.number().int().nonnegative().default(0),
});

/**
 * Ask for this client's author tag (§18.2, §18.5).
 *
 * ⚠ **No payload at all.** It carried an optional `count` sizing an id lease, and
 * the lease is gone; the field went with it. A client that still sends one is
 * unaffected — this is a plain `z.object`, so an unknown key is stripped rather
 * than refused, which is what lets the two halves of the wire move separately.
 */
export const DraftIdReqSchema = z.object({
  t: z.literal("draftIdReq"),
});

export const ChatSendSchema = z.object({
  t: z.literal("chatSend"),
  id: z.string().min(1).max(128),
  body: z.string().trim().min(1).max(CHAT_BODY_MAX),
  replyTo: z.string().min(1).max(128).optional(),
  docId: z.string().min(1).max(64).optional(),
  page: z.number().int().nonnegative().optional(),
});

export const ChatHistoryReqSchema = z.object({
  t: z.literal("chatHistoryReq"),
  before: z.number().int().nonnegative().optional(),
  limit: z.number().int().positive().optional(),
});

export const ClientMsgSchema = z.discriminatedUnion("t", [
  HelloSchema,
  OpMsgSchema,
  SheetOpMsgSchema,
  CommentOpMsgSchema,
  SheetColumnsMsgSchema,
  SheetHistoryReqSchema,
  DraftPushSchema,
  DraftPullSchema,
  DraftBranchMsgSchema,
  DraftIdReqSchema,
  ChatSendSchema,
  ChatHistoryReqSchema,
  PresenceMsgSchema,
  PingSchema,
]);
export type ClientMsg = z.infer<typeof ClientMsgSchema>;

// ── Server → Client ─────────────────────────────────────────────────────────

/**
 * §13.1's comments, as a room PERSISTS them — `amalgative_manage` D18.
 *
 * ⚠⚠ **`identities` is the whole point of this shape, and without it the ops are
 * not enough.** D18 gives `post` and `edit` the SAME LWW entity, deliberately, so a
 * replayed post cannot overwrite a newer edit. The consequence is that the first edit
 * REPLACES the post — and an `edit` carries neither `rowId` nor `author`. So the
 * winning ops alone cannot say which row an edited comment is on or who owns it, and
 * those are exactly the two facts §14.2's narrowing and §13.1's edit-own need.
 *
 * ⚠ **Both facts are IMMUTABLE**, which is what makes recording them separately
 * correct rather than a cache to invalidate: a comment does not change row and does
 * not change author. `Room` records them at post time and never updates them.
 *
 * ⚠ **This never goes in a `welcome`.** It is unnarrowed — every comment in the room,
 * including those on rows a given reader may not see — so it belongs to
 * `persistedSnapshot()` and nowhere else. Same trap the `sheet` field carries below,
 * and the reason `snapshot()` stays the safe one.
 */
export const CommentSnapshotSchema = z.object({
  /** The winning op per entity, exactly as the collection holds it. */
  ops: z.array(CommentOpSchema),
  /**
   * The original `post` of every comment the room knows, kept whole.
   *
   * ⚠⚠ **Widened from a `{commentId, rowId, author}` record on 2026-07-31, hours
   * after that record shipped, and the reason is worth keeping.** Row and author are
   * all that NARROWING and edit-own need, so the narrower record closed the restart
   * defect completely. It is not enough to **hydrate a client that has never seen the
   * comment**: to render one you also need `at`, `parentId` and a body, and after an
   * edit the winning op for `<id>` is the `edit`, which carries none of them. A
   * requirement arrived that the smaller record could not serve, so it grew.
   *
   * ⚠ Keeping the post is what makes `Room.commentStateFor` able to emit a `post`
   * first, which is the only op a fresh client can place.
   */
  posts: z.array(CommentPostOpSchema).default([]),
  /**
   * @deprecated Superseded by `posts`, which is a strict superset.
   *
   * ⚠ Read on hydration and never written, so a snapshot persisted during the few
   * hours this was the only record still restores narrowing and edit-own. Such a room
   * cannot hydrate a JOINER — the posts are genuinely absent — which is a strictly
   * better degradation than the empty maps it had before either existed.
   */
  identities: z
    .array(
      z.object({
        commentId: z.string().min(1),
        /** `null` is §13.1's sheet-level conversation — a real value, not "unset". */
        rowId: z.string().min(1).nullable(),
        author: z.string().min(1),
      }),
    )
    .optional(),
});
export type CommentSnapshot = z.infer<typeof CommentSnapshotSchema>;

/** A room snapshot: current markups per doc + layers per doc + page order.
 *
 *  Convergence note: `layers` and `pages` are WHOLE-VALUE LWW — the client sends
 *  the *resulting* layer list / page order in each op, so a late joiner needs
 *  only the latest value (no history replay). `pages[docId]` is the last-wins
 *  `PageOp` body whose `order` carries the full resulting page order. */
export const RoomSnapshotSchema = z.object({
  room: z.string(),
  /** markups[docId] = live (non-tombstoned) markups. */
  markups: z.record(z.array(MarkupSchema)),
  layers: z.record(z.array(LayerSchema)),
  pages: z.record(PageOpSchema).optional(),
  /**
   * Manage's sheet state (`docs/hosting.md` §2.1), when this room holds a sheet.
   *
   * ⚠ **Optional, and additive on purpose.** The editor's shipping
   * collaboration reads this schema, so a required key would break every client
   * in the field; an absent one means "not a sheet room" and no editor client
   * ever sees it. `amalgative_manage` `plan.md` D6's sheet-room decision was
   * explicitly ADDITIVE over generalising `Room` for the same reason.
   *
   * ⚠ **Unlike `markups`, this is FILTERED PER READER** (invariant 6). Two
   * members of one room legitimately receive different values here, so it must
   * never be cached as "the room's snapshot" and re-sent to somebody else.
   */
  sheet: SheetSnapshotSchema.optional(),
  /**
   * §13.1's comments, for PERSISTENCE only — see `CommentSnapshotSchema`.
   *
   * ⚠ Optional and additive, for `sheet`'s reason: a snapshot written before this
   * field existed must still load. ⚠⚠ And **never set by `snapshot()`** — it is
   * unnarrowed, so a `welcome` carrying it would hand every reader every comment in
   * the room, including those on rows invariant 6 withholds.
   */
  comments: CommentSnapshotSchema.optional(),
  /**
   * Deleted markups' tombstones, for PERSISTENCE only: `markupTombstones[docId]` = the
   * winning delete's stamp and the wall time it was written (what the sweep reads).
   *
   * ⚠⚠ Without it a restart forgot every deletion, and the first late `put` for a markup
   * somebody had deleted brought it back — the resurrection a tombstone exists to stop
   * (`docs/HUDDLE.md` §C3). ⚠ Optional and additive for `sheet`'s reason, and never set
   * by `snapshot()`: a joiner has no use for the ids of things that no longer exist.
   */
  markupTombstones: z.record(z.array(z.object({
    id: z.string().min(1),
    ts: z.number().int().nonnegative(),
    author: z.string().min(1),
    at: z.number().int().nonnegative(),
  }))).optional(),
  /**
   * ⚠⚠ **Draft's state is deliberately NOT in this snapshot — see `DraftSnapshot`.**
   * Both halves of it are wrong to put here. The DELTAS are the drawing's version
   * history and a snapshot is rewritten whole beside an oplog that is pruned on every
   * save, which is the ring-buffer defect that made Draft keep its `VersionLog` out
   * of its undo stack. The ID COUNTER is worse: a snapshot written only on eviction
   * means an ungraceful crash winds the counter back and **re-hands ordinals a client
   * is still spending**, which is the exact collision the lease exists to prevent.
   * Both live in the store's own append-only Draft tables, like `sheet_history`.
   */
  clock: z.number().int().nonnegative(),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;

export const WelcomeSchema = z.object({
  t: z.literal("welcome"),
  clientId: z.string(),
  snapshot: RoomSnapshotSchema,
  members: z.array(MemberSchema),
  clock: z.number().int().nonnegative(),
});

export const OpBroadcastSchema = z.object({
  t: z.literal("op"),
  ops: z.array(MarkupOpSchema),
  from: z.string(),
  clock: z.number().int().nonnegative(),
});

/**
 * Accepted SHEET ops, fanned out. Its own frame, not `op` with a widened array.
 *
 * ⚠ A separate `t` means an editor client that has never heard of sheets
 * ignores it by construction, and `OpBroadcastSchema` keeps validating exactly
 * what it always did. Widening `ops` would have made every editor client parse a
 * union it has no code for.
 *
 * ⚠ **The `ops` here are per-recipient.** Unlike an `op` frame, which is one
 * payload for every peer, this is built separately for each member from their
 * grant — an op naming a cell a reader may not see is withheld WHOLE, because a
 * blanked op still tells them the cell exists.
 */
export const SheetOpBroadcastSchema = z.object({
  t: z.literal("sheetOp"),
  ops: z.array(SheetOpSchema),
  from: z.string(),
  clock: z.number().int().nonnegative(),
});

/**
 * Sheet ops the server would not apply, returned to their author.
 *
 * ⚠ **Reported rather than dropped — `plan.md` invariant 8.** A refusal and an LWW
 * loss are different events and must not look alike: a loser's value was overwritten
 * and §13.3 shows them who by, while a refusal means they were never allowed. A
 * client told nothing about a refusal shows the edit as applied forever.
 *
 * ⚠ **Only ever sent to the author**, never broadcast. "Somebody tried to write a
 * cell and was refused" is information about a row the other members may not be
 * able to see, and a refusal fanned out would leak exactly what §2.6's op filter
 * exists to withhold.
 *
 * ⚠ `reason` is the discriminator string from `WriteRefusal`, not prose. The client
 * owns the wording — it knows the column's NAME, which the server deliberately does
 * not (A15).
 */
export const SheetRefusedSchema = z.object({
  t: z.literal("sheetRefused"),
  refused: z.array(z.object({ op: SheetOpSchema, reason: z.string() })),
});

export const PresenceBroadcastSchema = z.object({
  t: z.literal("presence"),
  members: z.array(MemberSchema),
});

export const PongSchema = z.object({ t: z.literal("pong") });

export const ERROR_CODES = [
  "unauthorized", // bad/expired token, no entitlement
  "room_full", // membership cap hit
  "schema_mismatch", // client SCHEMA_MAJOR != server
  "bad_message", // failed schema validation
  "seat_limit", // cloud: subscription seat cap hit
  "rate_limited",
  "internal",
  /*
   * Huddles (docs/HUDDLE.md §A10). ⚠ Additive: Redline's and Sequence's mirrors both
   * declare `code` as a plain string on purpose, so an older client parses these. Whether
   * a refusal is fatal is the frame's `fatal` flag, never the code.
   */
  "huddle_finished", // an op arrived while the Huddle is finishing or finished (non-fatal)
  "huddle_purged", // the Huddle no longer exists (fatal)
  "document_locked", // the document is locked or removed (non-fatal)
] as const;
export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ErrorSchema = z.object({
  t: z.literal("error"),
  code: ErrorCodeSchema,
  message: z.string(),
  /** true → the client should not blindly retry (auth/schema/seat problems). */
  fatal: z.boolean().default(false),
});

/**
 * §13.4's history, as ONE reader may see it.
 *
 * ⚠⚠ **Every entry here has been through `Room.sheetHistoryFor(grant)`.** History is
 * a second path to the same cell values — an entry carries what a cell held before a
 * change and after it — so a frame built from the STORE instead would hand a
 * §14.2-filtered reader the whole programme, one entry at a time. The store
 * deliberately does not narrow; the room does.
 *
 * ⚠ **`total` is what the reader MAY SEE, not what the room holds.** Sending the
 * room's true count would tell a subcontractor how many changes they are not being
 * shown, which is a row-existence signal with a number attached.
 */
export const SheetHistorySchema = z.object({
  t: z.literal("sheetHistory"),
  sheetId: z.string().min(1),
  entries: z.array(HistoryEntrySchema),
  total: z.number().int().nonnegative(),
});

/**
 * Comment ops fanned out, already narrowed for THIS recipient (§14.2).
 *
 * ⚠ **Narrowed per reader, and withheld WHOLE.** A comment op on a row the reader
 * may not see is dropped entirely — a stripped op would still say a conversation is
 * happening somewhere they cannot look, and row existence is what §14.2 withholds.
 */
export const CommentOpBroadcastSchema = z.object({
  t: z.literal("commentOp"),
  ops: z.array(CommentOpSchema),
  from: z.string(),
  clock: z.number().int().nonnegative(),
});

/**
 * Comment ops the server would not apply, returned to their author.
 *
 * ⚠ **Only ever sent to the author, never broadcast** — `sheetRefused`'s reason. "So
 * and so was refused a comment" is information about a row the other members may not
 * be allowed to know exists.
 *
 * ⚠ `reason` is a discriminator string (`role`, `row`, `not-author`,
 * `unknown-comment`), not prose — the client owns the wording.
 */
export const CommentRefusedSchema = z.object({
  t: z.literal("commentRefused"),
  refused: z.array(z.object({ op: CommentOpSchema, reason: z.string() })),
});

/**
 * Ordered deltas, server → client. Both the answer to a `draftPull` and the live
 * fan-out of somebody else's push — deliberately one frame.
 *
 * ⚠ **A catch-up and a live delta are the SAME thing here, and that is what makes
 * the offline case ordinary.** For an LWW room they differ: a live op is applied
 * against current state while a replay is a gap fill. For an append-only chain,
 * "deltas after `seq` N" is the only question there is, so a drafter who was on a
 * train for two hours takes the same path as one who blinked. §18.5 asks for exactly
 * that, and a second code path for reconnection is how it would have been lost.
 *
 * ⚠ **`head` is the branch's last `seq`**, so a client can tell a complete answer
 * from a clamped page without guessing from `entries.length`.
 */
export const DraftLogSchema = z.object({
  t: z.literal("draftLog"),
  branch: z.string().min(1),
  entries: z.array(DraftLogEntrySchema),
  head: z.number().int().nonnegative(),
});

/** The branches a drawing has. Sent on join and after any branch is created. */
export const DraftBranchesSchema = z.object({
  t: z.literal("draftBranches"),
  branches: z.array(DraftBranchSchema),
});

/**
 * A granted identity: an author TAG (§18.2, §18.5).
 *
 * ⚠ **Only ever sent to the client that asked.** It is that client's alone —
 * broadcasting it would hand two clients one identity, which is the exact collision
 * it exists to prevent.
 *
 * ⚠⚠ **THE TAG IS THE WHOLE FRAME, since 2026-08-05.** It also carried a `range` of
 * id ordinals, described here as "the backstop" for an UNSCOPED drawing. The client
 * never read it, and Draft now mints a tag in `createDrawing`, so no drawing it
 * would protect exists. `draft.ts`'s `DraftTagSchema` has the argument.
 *
 * ⚠ **The client stopped REQUIRING `range` first, in a separate release**, and that
 * ordering was the whole risk. There is no schema version on any Draft frame in
 * either direction, so neither half can detect the other's age: a client that
 * required the field would silently discard this frame and take no tag at all — the
 * collision, handed back by an upgrade. Removing a field from a frame is safe only
 * once every reader has stopped insisting on it.
 */
export const DraftIdsSchema = z.object({
  t: z.literal("draftIds"),
  tag: DraftTagSchema,
});

/**
 * A Draft request the server would not serve, returned to its author.
 *
 * ⚠ **Reported rather than dropped**, matching `sheetRefused` and `commentRefused`. A
 * client told nothing about a refusal shows the work as pushed forever — and for
 * Draft that is worse than for a cell, because the drafter's own log says the deltas
 * are shared when they are not.
 *
 * ⚠ **This is NOT the conflict path.** A push cannot conflict (see `DraftPushSchema`);
 * a refusal means the request was never allowed — a read-only role, or a branch that
 * does not exist. Confusing the two would put a merge behind an error dialog.
 *
 * ⚠ `reason` is a discriminator string, not prose — the client owns the wording.
 */
export const DraftRefusedSchema = z.object({
  t: z.literal("draftRefused"),
  /** `role` | `unknown-branch` | `branch-exists` | `bad-fork` */
  reason: z.string().min(1),
  branch: z.string().optional(),
});

export const ChatMessageBroadcastSchema = z.object({
  t: z.literal("chatMessage"),
  message: ChatMessageSchema,
});

export const ChatHistorySchema = z.object({
  t: z.literal("chatHistory"),
  messages: z.array(ChatMessageSchema),
  hasMore: z.boolean(),
});

export const ServerMsgSchema = z.discriminatedUnion("t", [
  WelcomeSchema,
  DraftLogSchema,
  DraftBranchesSchema,
  DraftIdsSchema,
  DraftRefusedSchema,
  OpBroadcastSchema,
  SheetOpBroadcastSchema,
  CommentOpBroadcastSchema,
  SheetRefusedSchema,
  CommentRefusedSchema,
  SheetHistorySchema,
  PresenceBroadcastSchema,
  ChatMessageBroadcastSchema,
  ChatHistorySchema,
  PongSchema,
  ErrorSchema,
  /*
   * Huddles (docs/HUDDLE.md §A10). ⚠ ADDITIVE: both mirrors parse an unknown `t` without
   * disconnecting, which is why these did not need PROTOCOL_VERSION to move — and why it
   * must not: that is an exact-equality gate that would refuse every Sequence client.
   */
  HuddleStateFrameSchema,
  RoomStateFrameSchema,
]);
export type ServerMsg = z.infer<typeof ServerMsgSchema>;

/** Parse a room id into `{ scope, projectId, docId? }`. Returns null if malformed. */
export function parseRoomId(
  room: string,
): { scope: RoomScope; projectId: string; docId?: string } | null {
  const [head, ...rest] = room.split(":");
  const body = rest.join(":");
  if (head === "project" && body) return { scope: "project", projectId: body };
  if (head === "doc" && body.includes("/")) {
    const slash = body.indexOf("/");
    const projectId = body.slice(0, slash);
    const docId = body.slice(slash + 1);
    if (projectId && docId) return { scope: "doc", projectId, docId };
  }
  return null;
}

/** Return the expected wire schema version string for a product (or legacy room schema). */
export function expectedSchemaFor(product?: ClientProduct): string {
  return product ? PRODUCT_SCHEMA_VERSIONS[product] : SCHEMA_VERSION;
}

function majorVersionOf(v: string): number {
  const head = v.split(".")[0] ?? "";
  return /^\d+$/.test(head) ? Number(head) : Number.NaN;
}

/** True when a client's declared schema version is compatible with this server. */
export function schemaCompatible(
  clientVersion: string,
  product?: ClientProduct,
  productSchemaVersion?: string,
): boolean {
  const clientMajor = majorVersionOf(product ? (productSchemaVersion ?? clientVersion) : clientVersion);
  const serverMajor = majorVersionOf(expectedSchemaFor(product));
  return Number.isFinite(clientMajor) && Number.isFinite(serverMajor) && clientMajor === serverMajor;
}
