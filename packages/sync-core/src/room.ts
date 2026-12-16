/**
 * A collaboration Room — the authoritative in-memory state for one doc or
 * project, plus its connected members. Pure logic: it receives ops, resolves
 * them LWW, and fans the accepted ones out to peers. It knows nothing about
 * sockets, storage, or auth (those wrap it).
 *
 * Clock model: a single monotonic `clock` increments once per *accepted* op.
 * Every fan-out carries the latest clock; a client remembers it and, on
 * reconnect, sends `since = lastClock`. If the room's bounded op-log still
 * covers that point, the client gets a lean DELTA (just the missed ops);
 * otherwise it gets a full snapshot. That is the whole reconnect story.
 */
import type {
  Markup,
  Layer,
  PageOp,
  MarkupOp,
  Member,
  Presence,
  RoomSnapshot,
  ServerMsg,
  CellOp,
  RowOp,
  SheetOp,
  CommentOp,
  CommentPostOp,
  SheetSnapshot,
  Grant,
  WriteRefusal,
  ErrorCode,
} from "@amalgative/protocol";
import {
  DENY_ALL,
  entityKey,
  commentEntityKey,
  narrowComments,
  mayCommentWrite,
  filterOp,
  filterRoster,
  mayWrite,
  narrowHistory,
  roleCanWrite,
} from "@amalgative/protocol";
import type { HistoryEntry } from "@amalgative/protocol";
import type { Connection } from "./connection.ts";
import type {
  DraftBranch,
  DraftDelta,
  DraftLogEntry,
  DraftSnapshot,
} from "@amalgative/protocol";
import { beats, Lamport, Register } from "./lww.ts";
import { LwwCollection } from "./collection.ts";
import { DraftLog, type DraftRefusal } from "./draftLog.ts";

export interface RoomConfig {
  /** Reject the (maxMembers+1)th join with `room_full`. 0 = unlimited. */
  maxMembers: number;
  /** How many recent accepted ops to retain for `since` delta replay. */
  oplogLimit: number;
  /** Tombstones older than this (wall-ms) are swept on `sweep()`. */
  tombstoneGraceMs: number;
  /** Injectable wall clock (tests pass a fake). */
  now: () => number;
}

export const DEFAULT_ROOM_CONFIG: RoomConfig = {
  maxMembers: 50,
  oplogLimit: 5000,
  tombstoneGraceMs: 5 * 60_000,
  now: () => Date.now(),
};

/** Hooks the RoomManager / storage subscribe to. All optional. */
export interface RoomHooks {
  /** Fired after ops are accepted — persistence appends them. */
  onOps?: (roomId: string, ops: MarkupOp[], clock: number) => void;
  /**
   * The same, for accepted SHEET ops — `amalgative_manage` ROADMAP 4.1.
   *
   * ⚠ **Additive rather than widening `onOps`, and its absence was silent data
   * loss.** `RoomManager` subscribes to `onOps` only to mark a room dirty, and a
   * room that is never dirty is never saved on eviction — so before this existed, a
   * sheet room that went idle for `idleEvictMs` lost every row and every cell, with
   * 116 tests green over it. ⚠ Widening `onOps` to carry both op types instead
   * would have changed a signature the editor's persistence is on, for no gain: a
   * doc room and a sheet room are never the same instance (`plan.md` D6).
   */
  onSheetOps?: (roomId: string, ops: SheetOp[], clock: number) => void;
  /**
   * Fired with newly recorded §13.4 history — `amalgative_manage` D16.
   *
   * ⚠ **Its own hook rather than a field on `onSheetOps`, and the reason is what
   * gets PERSISTED.** An op and its history entry are not the same record: the op
   * stream is pruned (`oplogLimit` here, and deleted up to the snapshot clock when a
   * room saves) because it is a catch-up buffer, while history is the authoritative
   * record and must be appended and kept. Carrying them on one hook would invite a
   * host to persist them the same way, which is precisely the truncation D16 exists
   * to avoid.
   *
   * ⚠ **Entries are UNNARROWED here.** This goes to a store, not to a socket; a host
   * that forwards it to a reader without `sheetHistoryFor` hands over every value in
   * the room. The name says `record`, not `send`.
   */
  onSheetHistory?: (roomId: string, entries: HistoryEntry[]) => void;
  /**
   * Draft's accepted deltas, for DURABLE append — `amalgative_draft` spec.md §18.
   *
   * ⚠⚠ **Persisted as it happens, and never via the snapshot or the oplog.** This is
   * `onSheetHistory`'s rule, and for Draft it is stricter: these deltas ARE the
   * drawing's version history. The oplog beside a snapshot is deleted up to the
   * snapshot clock on every save, and a snapshot is rewritten whole — either route
   * would silently truncate the record a drafter comes back for on Thursday, which is
   * the exact defect that made Draft keep its `VersionLog` out of its undo stack.
   *
   * ⚠ **A failed write is swallowed**, matching `onSheetHistory`: `ws-host` HANGS on
   * an unhandled rejection inside an op handler, and wedging the connection is worse
   * than losing the write, which is still in the room's memory for everyone attached.
   */
  onDraftDeltas?: (roomId: string, entries: DraftLogEntry[]) => void;
  /**
   * Draft's branch registry and id counter, whenever either changes.
   *
   * ⚠⚠ **Fired on every LEASE, and that is not over-eager.** The counter is the one
   * piece of Draft state where losing a write is worse than losing an edit: a
   * rewound counter re-hands ordinals that a client is still spending, and two
   * entities with one handle make every §18.3 merge rule meaningless. Waiting for
   * the eviction snapshot would leave exactly that window open.
   */
  onDraftState?: (roomId: string, state: DraftSnapshot) => void;
  /** Fired when the last member leaves — manager schedules eviction/persist. */
  onEmpty?: (roomId: string) => void;
}

interface OpLogEntry {
  clock: number;
  op: MarkupOp;
}

interface MemberState {
  conn: Connection;
  presence: Presence;
}

export class RoomFullError extends Error {}

/**
 * Whether a grant may write at all, before any per-row or per-column question.
 *
 * ⚠ Delegates to the vendored `roleCanWrite` rather than re-deriving it. A second
 * copy of "who may edit" is how a server ends up disagreeing with the client
 * about a permission, and `sheetPermissions.ts` is explicit that Manage's six
 * roles arrive already down-mapped to the wire's four — so this file must not
 * reason about roles on its own.
 */
function roleMayWrite(grant: Grant): boolean {
  return roleCanWrite(grant.role);
}

/** Result of a join: either a full snapshot (fresh/gap-too-old) or a delta. */
export type JoinResult =
  | { kind: "welcome"; snapshot: RoomSnapshot; members: Member[]; clock: number }
  | { kind: "delta"; ops: MarkupOp[]; members: Member[]; clock: number };

export class Room {
  readonly id: string;
  private readonly cfg: RoomConfig;
  private readonly hooks: RoomHooks;

  private readonly lamport = new Lamport();
  private clock = 0;
  private oldestClock = 1; // clock of the oldest op still in the log

  /**
   * Markups, as a scoped entity-keyed LWW collection (scope = docId).
   *
   * ⚠ The shape moved to `LwwCollection` unchanged — see that file for why
   * (`amalgative_manage` A6: generalize the entity key, do not write a second
   * engine). Manage's rooms will hold the same collection keyed by sheet and
   * cell rather than doc and markup.
   */
  private readonly markups = new LwwCollection<Markup>();
  private readonly layers = new Map<string, Register<Layer[]>>();
  private readonly pages = new Map<string, Register<PageOp>>();

  /**
   * Manage's sheet state — `docs/hosting.md` §2.1, `amalgative_manage` A6.
   *
   * ⚠ **TWO collections, rows and cells kept apart.** They could share one, since
   * `entityKey` already returns different ids for them — but a row id is used
   * bare while a cell id is `rowId:columnId`, so a row id that itself contained a
   * colon could collide with a cell of another row. `entityKey` is duplicated
   * byte-for-byte in Manage (`CLAUDE.md` makes that a hard rule, because if the
   * two sides disagree the same cell becomes two entities), so the fix cannot be
   * to change the key. Two maps makes the collision impossible without touching
   * it at all.
   *
   * ⚠ **The values are the winning OPS, not reconstructed rows or cells.** The
   * server does not know what a cell value means and must not learn: A15 puts
   * cell content on the TypeScript side of the line, and `sheet.ts` passes the
   * value through untouched.
   */
  private readonly sheetCells = new LwwCollection<CellOp>();
  private readonly sheetRows = new LwwCollection<RowOp>();

  /**
   * §13.1's comments — `amalgative_manage` D18.
   *
   * ⚠ **A THIRD collection, apart from cells and rows**, for the reason above: a
   * comment entity id is `<id>`, `<id>:resolved`, `<id>:deleted` or
   * `<id>:reaction:<emoji>:<actor>`, and sharing a map with cells (`rowId:columnId`)
   * would let a contrived id collide. The keys are duplicated byte-for-byte in
   * Manage and cannot be changed to dodge that; a separate map costs nothing.
   */
  private readonly comments = new LwwCollection<CommentOp>();

  /**
   * ⚠⚠ **Comment id → row id, and comment id → author. These CANNOT be read back
   * out of the collection, which is the whole reason they exist.**
   *
   * D18 gives `post` and `edit` the SAME LWW entity — deliberately, so a replayed
   * post cannot overwrite a newer edit. The consequence is that the first edit
   * REPLACES the stored post, and an `edit` op carries neither `rowId` nor `author`.
   * So the moment somebody edits a comment, the room would forget which row it is on
   * and who owns it — and those are exactly the two facts §14.2's narrowing and
   * §13.1's edit-own need.
   *
   * They are recorded at post time and never updated, which is correct because both
   * are immutable: a comment does not change row and does not change author.
   *
   * ⚠⚠ **THEY ARE NOW PERSISTED, and until 2026-07-31 they were not.** These are
   * in-memory maps that **cannot be rebuilt from the collection** — an edited
   * comment's winning op is the `edit`, which carries neither field, so the post is
   * gone. A rehydrated room therefore used to hold the comment collection with both
   * maps EMPTY. The failure was safe but lossy: every non-post op resolved to an
   * unknown row, `narrowComments` withheld it (it fails closed on `undefined`), and
   * `applyCommentOps` refused further edits as `unknown-comment` — nobody saw a
   * comment they should not, and people stopped seeing comments they should.
   *
   * ⚠⚠ **And the gap was WIDER than the maps: comments were in no persisted snapshot
   * at all.** `persistedSnapshot()` carried markups, layers, pages and sheet state
   * and simply never mentioned them, so a restart lost every comment in the room, not
   * merely its row and author. Persisting the maps alone would have restored a
   * lookup pointing at comments that no longer existed. Both halves now travel
   * together as `RoomSnapshot.comments` — the winning ops, and these two facts beside
   * them as `identities`.
   *
   * They are recorded at post time and never updated, which is correct because both
   * are immutable, and it is also what makes persisting them safe rather than a cache
   * to invalidate.
   *
   * ⚠ **Do NOT "fix" any of this by putting `rowId` and `author` on every op
   * instead**: the server narrows on that row, so a client could then lie about which
   * row its comment belongs to. The facts must come from the room's own record of the
   * post, which is what these are.
   *
   * ⚠ Still owed, and a different problem: nothing calls `commentStateFor`, so a
   * client JOINING a room is never sent the comments that are already in it.
   * Persistence makes the room remember them; it does not make anybody receive them.
   */
  private readonly commentRow = new Map<string, string | null>();
  private readonly commentAuthor = new Map<string, string>();

  /**
   * The original `post` of every comment, kept whole — what a JOINER is hydrated from.
   *
   * ⚠⚠ **The two maps above are not enough for this, and that is why it exists.** Row
   * and author are everything NARROWING and edit-own need, so they close the restart
   * defect on their own. Rendering a comment somebody has never seen also needs `at`,
   * `parentId` and a body — and after an edit the winning op for `<id>` is the `edit`,
   * which carries none of them. **`post` is the only op a fresh client can place**, so
   * the room has to be able to produce one.
   *
   * ⚠ Written at post time and never updated, exactly like the maps: a comment does
   * not change row, author, parent or creation time. The BODY here is the original,
   * which is why `commentStateFor` redacts it rather than sending it — see there.
   */
  private readonly commentPosts = new Map<string, CommentPostOp>();

  private readonly oplog: OpLogEntry[] = [];
  /**
   * The sheet op-log, separate from the markup one but sharing the room's CLOCK.
   *
   * One monotonic clock per room is what makes `since`-based reconnect work at
   * all, and a room holds a doc or a sheet, never both — so two logs filtered by
   * one clock cannot interleave in practice and would still be correct if they
   * did.
   */
  private readonly sheetOplog: { clock: number; op: SheetOp }[] = [];
  /**
   * §13.4's history — `amalgative_manage` D16, which makes THIS side authoritative.
   *
   * ⚠ **Separate from `sheetOplog`, and not derivable from it.** The oplog is a
   * catch-up buffer: it is pruned to `oplogLimit` here and DELETED up to the
   * snapshot clock when a room persists, because its job is letting a reconnecting
   * client catch up. A history built on it would truncate silently at an interval
   * nobody chose. That fact is what decided D16.
   *
   * ⚠ Capped like the oplog, and for now in memory only — nothing persists it yet.
   */
  private readonly sheetHistory: HistoryEntry[] = [];
  /**
   * Each member's grant, for per-reader fan-out (invariant 6).
   *
   * ⚠ **A member absent from this map gets `DENY_ALL`, never "everything".**
   * That is the entire security posture of the sheet surface: the failure mode of
   * a forgotten `setSheetGrant` is a reader who sees nothing and complains, not a
   * reader who silently sees a programme they were never granted.
   */
  private readonly sheetGrants = new Map<string, Grant>();
  /**
   * Per sheet, the column ids the ENGINE owns — `docs/hosting.md` §2.3, A5.
   *
   * ⚠ **The host declares this; no client sends it, and that is the whole point.**
   * §2.3's complaint about the previous state was that A5 lived at the client
   * (`validateCellOp`) "and nowhere else, which is exactly the arrangement §2.6
   * rejects for permissions: a client-side check is a convenience, not a rule." A
   * wire op carrying the list would have moved the check without moving the trust —
   * a client that lied about which columns are derived would be believed. So this
   * follows `setSheetGrant`'s seam exactly: the host knows the sheet, `sync-core`
   * does not, and the room holds only what it was told.
   *
   * ⚠ **An IDS list, not types.** A15 keeps cell content on the TypeScript side of
   * the line and `sheet.ts` passes every value through untouched. The room must be
   * able to refuse a write without being able to say what the column is.
   *
   * ⚠ **A sheet absent from this map has NOT declared, which is not the same as
   * declaring none.** Absent refuses every cell op (`columns-undeclared`); an empty
   * array accepts them all. A single map with a permissive default would make a
   * host that forgot the call indistinguishable from a sheet with no derived
   * columns — and that silent-permission failure is the exact shape of the bug
   * §2.3 was opened to close.
   */
  private readonly derivedColumns = new Map<string, ReadonlySet<string>>();
  /**
   * Draft's branch chains (`amalgative_draft` spec.md §18).
   *
   * ⚠ **Constructed for every room and empty in almost all of them**, exactly like
   * the sheet collections above. `inUse` keeps an editor room's snapshot free of a
   * `draft` key it never had.
   */
  private readonly draft = new DraftLog();
  private readonly members = new Map<string, MemberState>();

  constructor(id: string, cfg: RoomConfig = DEFAULT_ROOM_CONFIG, hooks: RoomHooks = {}) {
    this.id = id;
    this.cfg = cfg;
    this.hooks = hooks;
  }

  get memberCount(): number {
    return this.members.size;
  }

  /** Live markups in this room, every document scope together — a removed markup does not count. */
  get markupCount(): number {
    return this.markups.liveCount;
  }

  // ── Rehydration (from storage) ────────────────────────────────────────────

  /** Seed room state from a persisted snapshot (before any member joins). */
  hydrate(snapshot: RoomSnapshot): void {
    for (const [docId, list] of Object.entries(snapshot.markups)) {
      this.markups.hydrate(
        docId,
        list.map((m) => [m.id, { value: m, stamp: { ts: m.createdAt, author: m.author } }] as const),
      );
    }
    /* ⚠ The deletions too — a restart must not forget them (see `markupTombstones`). */
    for (const [docId, list] of Object.entries(snapshot.markupTombstones ?? {})) this.markups.hydrateTombstones(docId, list);
    for (const [docId, layers] of Object.entries(snapshot.layers)) {
      const reg = new Register<Layer[]>();
      reg.set(layers, { ts: 0, author: "\u0000hydrate" });
      this.layers.set(docId, reg);
    }
    for (const [docId, order] of Object.entries(snapshot.pages ?? {})) {
      const reg = new Register<PageOp>();
      reg.set(order, { ts: 0, author: "\u0000hydrate" });
      this.pages.set(docId, reg);
    }
    // Manage's sheet state, when this room has any. Absent means a doc room.
    //
    // ⚠ Hydration bypasses LWW (there is nothing to race), so the stamps come
    // from the ops themselves rather than the `\u0000hydrate` sentinel the
    // whole-value registers above use: a sheet op CARRIES its own Lamport stamp,
    // and inventing ts 0 for it would make every hydrated cell lose its next race
    // against a client that still remembers the real timestamp.
    for (const [sheetId, state] of Object.entries(snapshot.sheet ?? {})) {
      this.sheetRows.hydrate(
        sheetId,
        state.rows.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      this.sheetCells.hydrate(
        sheetId,
        state.cells.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      // ⚠ And the room's Lamport clock must observe them, or the first write after
      // a restart is stamped BEHIND the state it is editing and silently loses.
      for (const op of [...state.rows, ...state.cells]) this.lamport.observe(op.ts);
      // ⚠ The A5 declaration is restored too, or a restarted room refuses every
      // cell op (`columns-undeclared`) until the host thinks to re-declare — and
      // "the schedule stopped accepting edits after a restart" is a fail-closed
      // outage rather than a fail-closed permission. Safe to read from here: this
      // is the server's own store, which is the only thing A16 lets it hydrate
      // from (see `persistedSnapshot`).
      this.derivedColumns.set(sheetId, new Set(state.derivedColumnIds));
    }
    this.hydrateComments(snapshot.comments);
    this.clock = snapshot.clock;
    this.oldestClock = snapshot.clock + 1;
  }

  /**
   * Restore §13.1's comments and the two facts that cannot be derived from them.
   *
   * ⚠ **The identity map is rebuilt from any surviving `post` ops FIRST, and the
   * persisted `identities` are laid on top.** A snapshot written before this field
   * existed has ops and no identities; recovering what those ops still carry means
   * such a room comes back with its *unedited* comments working, instead of with the
   * old bug in full. The explicit list wins where both have an answer, because it is
   * the only source that survives an edit.
   *
   * ⚠ **The room's Lamport clock must observe the restored stamps**, exactly as the
   * sheet's hydration does: without it the first comment written after a restart is
   * stamped BEHIND the state it is amending and silently loses.
   */
  private hydrateComments(snapshot: RoomSnapshot["comments"]): void {
    if (!snapshot) return;
    for (const op of snapshot.ops) {
      if (op.kind === "post") this.rememberPost(op);
    }
    for (const post of snapshot.posts) this.rememberPost(post);
    // ⚠ **Legacy, read and never written** — a snapshot from the few hours when the
    // record was `{commentId, rowId, author}` still restores narrowing and edit-own.
    // It cannot restore a POST, so such a room cannot hydrate a joiner; that is a
    // strictly better degradation than the empty maps it had before either existed.
    for (const { commentId, rowId, author } of snapshot.identities ?? []) {
      this.commentRow.set(commentId, rowId);
      this.commentAuthor.set(commentId, author);
    }
    this.comments.hydrate(
      // ⚠ Scoped by the ROOM id, matching `applyCommentOps` — a comment op carries
      // no sheet id, because a room holds exactly one sheet.
      this.id,
      snapshot.ops.map((op) => [commentEntityKey(this.id, op).id, { value: op, stamp: op.stamp }] as const),
    );
    for (const op of snapshot.ops) this.lamport.observe(op.stamp.ts);
  }

  // ── Membership ────────────────────────────────────────────────────────────

  /**
   * Add a connection to the room and compute its initial sync payload. Throws
   * RoomFullError if the cap is hit. Does NOT itself send — the caller sends the
   * returned frame(s) + then calls `broadcastPresence()` so the new roster
   * reaches everyone.
   */
  join(conn: Connection, presence: Presence, since?: number): JoinResult {
    if (this.cfg.maxMembers > 0 && this.members.size >= this.cfg.maxMembers && !this.members.has(conn.id)) {
      throw new RoomFullError(`room ${this.id} at capacity (${this.cfg.maxMembers})`);
    }
    this.members.set(conn.id, { conn, presence });
    // ⚠ Narrowed for the JOINER, because this roster goes straight into their
    // `welcome` frame. In a sheet room that means `setSheetGrant` must be called
    // BEFORE `join` — see `rosterFor`. A host that gets the order wrong hands the
    // joiner `DENY_ALL`, so they see only themselves and say so, which is the
    // failure this surface is built to prefer.
    const members = this.rosterFor(conn.id);

    // Reconnect fast-path: the op-log still covers the client's `since`.
    if (since !== undefined && since >= this.oldestClock - 1 && since <= this.clock) {
      const ops = this.opsSince(since);
      return { kind: "delta", ops, members, clock: this.clock };
    }
    return { kind: "welcome", snapshot: this.snapshot(), members, clock: this.clock };
  }

  /** Remove a member; fires `onEmpty` when the room drains. Returns the UNFILTERED
   *  roster — it is a return value for the caller's bookkeeping, not a frame. The
   *  host follows this with `broadcastPresence()`, which narrows per member. */
  leave(clientId: string): Member[] {
    this.members.delete(clientId);
    if (this.members.size === 0) this.hooks.onEmpty?.(this.id);
    return this.roster();
  }

  setPresence(clientId: string, presence: Presence): void {
    const m = this.members.get(clientId);
    if (m) m.presence = presence;
  }

  /**
   * The FULL roster, no grant applied.
   *
   * ⚠ **Not for a member's socket in a sheet room** — use `rosterFor`. This is the
   * operator's view (`RoomManager.list()`, the admin console) and the doc-room
   * path, where there are no rows to leak because a markup room has no grants. Same
   * split as `snapshot()` / `persistedSnapshot()`: the unnarrowed one exists, and it
   * is named so that reaching for it on a fan-out path looks wrong.
   */
  roster(): Member[] {
    return [...this.members.entries()].map(([clientId, m]) => ({ clientId, presence: m.presence }));
  }

  /**
   * The roster as ONE member may see it — `docs/hosting.md` §2.6, both axes.
   *
   * ⚠ **A doc room is byte-for-byte unaffected, and that is what the discriminator
   * below is for.** `sheetGrants` is empty in a markup room and non-empty in a
   * sheet room, because the sheet surface refuses to serve anybody without a grant.
   * So an empty map means "this is not a sheet room" and the full roster is
   * returned — the editor's shipping presence path is not on this diff. ⚠ If it were
   * keyed on anything else, `DENY_ALL` would collapse every editor roster to one
   * member the moment this shipped.
   *
   * ⚠ **The corollary is an ordering requirement, not a suggestion:** in a sheet
   * room the host must `setSheetGrant` before `join`, or the first roster the joiner
   * sees is a `DENY_ALL` one. Fail-closed, but visibly wrong to the user, which is
   * the point.
   *
   * ⚠ **This is the ONLY narrowing site, deliberately.** §2.6's risk table asks for
   * "one chokepoint every op passes through, not filters sprinkled at emission
   * sites", and a roster is emitted three times — on this member's join, on every
   * later join, and on every move. A separate `broadcastSheetPresence()` would have
   * left the third one to be remembered.
   */
  rosterFor(clientId: string): Member[] {
    if (this.sheetGrants.size === 0) return this.roster();
    return filterRoster(this.roster(), this.sheetGrantOf(clientId), clientId);
  }

  /** Force-disconnect a member (admin kick). Returns true if they were present.
   *  Closing the socket fires the transport's close → `leave` cleans up. */
  kick(clientId: string, message = "removed by host", code: ErrorCode = "unauthorized"): boolean {
    const m = this.members.get(clientId);
    if (!m) return false;
    m.conn.send({ t: "error", code, message, fatal: true });
    m.conn.close("kicked");
    return true;
  }

  /** Send a frame to every member (optionally excluding one client id). */
  broadcast(msg: ServerMsg, exceptClientId?: string): void {
    for (const [id, m] of this.members) {
      if (id === exceptClientId) continue;
      m.conn.send(msg);
    }
  }

  /**
   * Send every member the roster, each narrowed to what they may see.
   *
   * ⚠ **One payload per member, and it cannot reuse `broadcast()`** — for the same
   * reason `broadcastSheetOps` cannot: an identical frame would hand everyone the
   * union of what any of them may see. Unlike ops there is no "send nothing" case,
   * because a reader is always in their own roster (`filterRoster`).
   */
  broadcastPresence(): void {
    for (const [clientId, m] of this.members) {
      m.conn.send({ t: "presence", members: this.rosterFor(clientId) });
    }
  }

  // ── Ops ───────────────────────────────────────────────────────────────────

  /**
   * Apply a batch of ops from `fromClientId`. Returns the subset that WON their
   * LWW race (already fanned out to peers + reported to `onOps`). Losers are
   * dropped silently — the client's own optimistic state is already newer-or-
   * equal, so there's nothing to correct.
   */
  applyOps(fromClientId: string, ops: MarkupOp[]): MarkupOp[] {
    const accepted: MarkupOp[] = [];
    for (const op of ops) {
      this.lamport.observe(op.ts);
      if (this.applyOne(op)) {
        const clock = ++this.clock;
        this.oplog.push({ clock, op });
        accepted.push(op);
      }
    }
    if (this.oplog.length > this.cfg.oplogLimit) {
      const drop = this.oplog.length - this.cfg.oplogLimit;
      this.oplog.splice(0, drop);
      this.oldestClock = this.oplog[0]?.clock ?? this.clock + 1;
    }
    if (accepted.length > 0) {
      this.broadcast({ t: "op", ops: accepted, from: fromClientId, clock: this.clock }, fromClientId);
      this.hooks.onOps?.(this.id, accepted, this.clock);
    }
    return accepted;
  }

  private applyOne(op: MarkupOp): boolean {
    const stamp = { ts: op.ts, author: op.author };
    switch (op.kind) {
      case "put":
        return this.markups.put(op.docId, op.markup.id, op.markup, stamp);
      case "delete":
        return this.markups.delete(op.docId, op.id, stamp, this.cfg.now());
      case "layers": {
        return this.layerReg(op.docId).set(op.layers, stamp);
      }
      case "pages": {
        return this.pageReg(op.docId).set(op.order, stamp);
      }
    }
  }

  /** Ops with clock strictly greater than `since` (for delta reconnect). */
  opsSince(since: number): MarkupOp[] {
    const out: MarkupOp[] = [];
    for (const e of this.oplog) if (e.clock > since) out.push(e.op);
    return out;
  }

  // ── The sheet surface (Manage) ────────────────────────────────────────────
  //
  // Additive beside the markup methods above rather than a generalisation of
  // them — `amalgative_manage` `plan.md` D6. The editor's shipping collaboration
  // depends on every signature above, a doc room and a sheet room are never the
  // same instance (so genericity would buy nothing at runtime), and the family
  // has deliberately deferred the third consumer that would justify it
  // (`CLAUDE.md`: do not vendor Build's element schema yet).
  //
  // ⚠ **Every method here takes a `Grant`, and that is not a convenience.**
  // Invariant 6 says permission is evaluated server-side, per reader, per row,
  // per column. Making the grant a required PARAMETER means there is no way to
  // call the sheet surface without having answered "as whom?" — the compiler
  // enforces the property that a comment would only ask for.

  /**
   * Record a member's grant. Call before they are sent anything.
   *
   * ⚠ Not part of `join`, because a grant is resolved by the host against the
   * sheet and the reader's dynamic views (§14.2) — work `sync-core` must not do,
   * since it has no storage and no idea what a view is.
   */
  setSheetGrant(clientId: string, grant: Grant): void {
    this.sheetGrants.set(clientId, grant);
  }

  /** The grant this member was given, or DENY_ALL. Never "everything". */
  /**
   * Every row and cell this room holds for one sheet, UNFILTERED.
   *
   * ⚠ **For the HOST to resolve a grant with, and never for a socket.** §10.2 draws
   * the line: "a grant is resolved by the host against the sheet and the reader's
   * dynamic views — work `sync-core` must not do". Resolving §14.2's row filter
   * means reading cell VALUES, so the host needs them; the room still never decides
   * anything from them. ⚠ Everything a client is SENT goes through `sheetSnapshot`
   * or `narrow`, which take a grant. This does not, and must not reach either.
   */
  sheetStateForHost(sheetId: string): { rowIds: string[]; cells: { rowId: string; columnId: string; value: unknown }[] } {
    const rows = this.sheetRows.liveByScope()[sheetId] ?? [];
    const cells = this.sheetCells.liveByScope()[sheetId] ?? [];
    return {
      rowIds: rows.map((op) => op.rowId),
      cells: cells.map((op) => ({ rowId: op.rowId, columnId: op.columnId, value: op.value })),
    };
  }

  sheetGrantOf(clientId: string): Grant {
    return this.sheetGrants.get(clientId) ?? DENY_ALL;
  }

  /**
   * Declare which of a sheet's columns the engine owns. Call before any cell op
   * for that sheet is accepted — see `derivedColumns`.
   *
   * ⚠ Re-declaring REPLACES. A column that stops being a formula stops being
   * derived, and a set that could only grow would refuse writes to a column the
   * user has just made authored again.
   */
  setDerivedColumns(sheetId: string, columnIds: Iterable<string>): void {
    this.derivedColumns.set(sheetId, new Set(columnIds));
  }

  /** What was declared for this sheet, or `null` if nothing was — see A5's gate. */
  derivedColumnsOf(sheetId: string): ReadonlySet<string> | null {
    return this.derivedColumns.get(sheetId) ?? null;
  }

  /**
   * Apply sheet ops from one client, as that client.
   *
   * Returns the ops that were accepted AND the ones refused, with a reason.
   * ⚠ Refusals are REPORTED, not dropped: a refusal and an LWW loss are
   * different events — a loser's value was overwritten (§13.3 shows them who by),
   * a refusal means they were never allowed — and a client told nothing would
   * show the edit as applied forever.
   */
  applySheetOps(
    fromClientId: string,
    ops: SheetOp[],
    grant: Grant,
  ): { accepted: SheetOp[]; refused: { op: SheetOp; reason: WriteRefusal }[] } {
    const accepted: SheetOp[] = [];
    const refused: { op: SheetOp; reason: WriteRefusal }[] = [];
    for (const op of ops) {
      const verdict = this.maySheetWrite(grant, op);
      if (!verdict.ok) {
        refused.push({ op, reason: verdict });
        continue;
      }
      // ⚠ Observed only for ops we ACCEPT the right to write. Observing a
      // refused op's timestamp would let an unauthorised client drag the room's
      // Lamport clock forward and make everyone else's next write lose.
      this.lamport.observe(op.ts);
      /**
       * ⚠ **The BEFORE value is read here and nowhere else**, because this is the
       * last moment it exists: `applySheetOne` replaces it. §13.4 asks for old value
       * AND new value, and the old one has no other source — a client's diff is not
       * available here and would not be trustworthy if it were.
       */
      const before = this.sheetValueBefore(op);
      if (this.applySheetOne(op)) {
        const clock = ++this.clock;
        this.sheetOplog.push({ clock, op });
        this.recordHistory(op, before);
        accepted.push(op);
      }
    }
    if (this.sheetOplog.length > this.cfg.oplogLimit) {
      this.sheetOplog.splice(0, this.sheetOplog.length - this.cfg.oplogLimit);
    }
    if (accepted.length > 0) {
      this.broadcastSheetOps(accepted, fromClientId);
      // ⚠ Without this the room is never marked dirty and eviction skips the save
      // entirely — see `onSheetOps`. The markup path has had this line since it was
      // written; the sheet path shipped without it.
      this.hooks.onSheetOps?.(this.id, accepted, this.clock);
    }
    return { accepted, refused };
  }

  /**
   * Apply §13.1's comment ops from one client, as that client — D18.
   *
   * Mirrors `applySheetOps`: refusals are RETURNED rather than dropped, because a
   * refusal and an LWW loss are different events and a client told nothing shows the
   * comment as posted forever.
   *
   * ⚠ **Ownership is enforced HERE, and this is the enforcement** — Manage's
   * `validateCommentOp` is a client-side convenience and invariant 6 says a
   * client-side check is not a permission. §13.1's "edit, delete-**own**" is asked of
   * the stored author, which is why `commentAuthor` exists.
   *
   * ⚠ **`resolve` and `react` are NOT own-only, deliberately.** §13.1 grants resolve
   * to the thread and reacting to somebody else's comment is the entire point of a
   * reaction. Only `edit` and `delete` are restricted.
   *
   * ⚠ **An op naming a comment the room has never seen is REFUSED.** It cannot be
   * placed on a row, so it cannot be permission-checked or narrowed — and accepting
   * an uncheckable write is how a comment lands on a row its author could not see.
   * Fail closed, matching `narrowComments`.
   */
  applyCommentOps(
    fromClientId: string,
    ops: CommentOp[],
    grant: Grant,
  ): { accepted: CommentOp[]; refused: { op: CommentOp; reason: string }[] } {
    const accepted: CommentOp[] = [];
    const refused: { op: CommentOp; reason: string }[] = [];

    for (const op of ops) {
      // A post carries its own row; everything else has to be looked up.
      const rowId = op.kind === "post" ? op.rowId : this.commentRow.get(op.commentId);
      if (op.kind !== "post" && rowId === undefined) {
        refused.push({ op, reason: "unknown-comment" });
        continue;
      }

      const verdict = mayCommentWrite(grant, rowId);
      if (!verdict.ok) {
        refused.push({ op, reason: verdict.reason });
        continue;
      }

      if (op.kind === "edit" || op.kind === "delete") {
        const owner = this.commentAuthor.get(op.commentId);
        // ⚠ An unknown owner is refused rather than allowed. See the header.
        if (owner === undefined || owner !== op.stamp.author) {
          refused.push({ op, reason: "not-author" });
          continue;
        }
      }

      // ⚠ Observed only for ops we accept, exactly as `applySheetOps` does: a
      // refused op must not drag the room's Lamport clock forward.
      this.lamport.observe(op.stamp.ts);
      // ⚠ Scoped by the ROOM id, not by a sheet id on the op — a comment op does
      // not carry one, because a room holds exactly one sheet.
      const { scope, id } = commentEntityKey(this.id, op);
      if (!this.comments.put(scope, id, op, op.stamp)) continue;

      // ⚠ Recorded AFTER the write wins, and only for a post — these two facts are
      // immutable, and re-recording them on a later op would let an edit relocate a
      // comment onto a different row.
      // ⚠ Kept WHOLE as well as indexed: the two maps cannot hydrate a client that
      // has never seen this comment. See `commentPosts`.
      if (op.kind === "post") this.rememberPost(op);
      this.clock += 1;
      accepted.push(op);
    }

    if (accepted.length > 0) this.broadcastCommentOps(accepted, fromClientId);
    return { accepted, refused };
  }

  /**
   * Fan accepted comment ops out, narrowed per reader.
   *
   * ⚠ Every recipient gets their OWN filtered list — `narrowComments` with this
   * room's `commentRow` as the lookup — and a reader left with nothing is sent
   * nothing at all. An empty frame would still say "something happened somewhere you
   * cannot see", which is the disclosure §14.2 exists to prevent.
   */
  private broadcastCommentOps(ops: CommentOp[], exceptClientId: string): void {
    for (const [clientId, m] of this.members) {
      if (clientId === exceptClientId) continue;
      const grant = this.sheetGrantOf(clientId);
      const mine = narrowComments(ops, (op) => this.commentRowOf(op), grant);
      if (mine.length === 0) continue;
      m.conn.send({ t: "commentOp", ops: mine, from: exceptClientId, clock: this.clock });
    }
  }

  /**
   * Record a post's identity and keep the post itself.
   *
   * ⚠ One place, called from `applyCommentOps` and from both hydration paths, so the
   * three facts can never be written apart. ⚠ Never updated after the first write:
   * a comment does not change row, author, parent or creation time, which is what
   * makes storing them once correct rather than a cache to invalidate.
   */
  private rememberPost(op: CommentPostOp): void {
    this.commentRow.set(op.commentId, op.rowId);
    this.commentAuthor.set(op.commentId, op.author);
    this.commentPosts.set(op.commentId, op);
  }

  /**
   * The row a comment op is about — `undefined` when the room cannot say.
   *
   * ⚠ `undefined` is a real answer and callers must fail closed on it. See
   * `narrowComments`; it is one keystroke from `null`, which means the opposite.
   */
  private commentRowOf(op: CommentOp): string | null | undefined {
    return op.kind === "post" ? op.rowId : this.commentRow.get(op.commentId);
  }

  /**
   * The comments one reader may see, as ops they can APPLY — hydration on join.
   *
   * ## ⚠⚠ Why this is not simply the winning ops
   *
   * D18 gives `post` and `edit` the same LWW entity, so the winner for `<id>` is the
   * `edit` the moment anybody edits — and an `edit` carries no row, no author, no
   * `at` and no `parentId`. **A client that has never seen the comment cannot place
   * it**, and Manage's `applyRemote` drops it as unknown, exactly as the server
   * refuses an unknown comment. So the preserved `post` is emitted FIRST, and the
   * winning ops follow it.
   *
   * ⚠⚠ **The post's body is REDACTED whenever it is not the current one**, which is
   * the security half. The stored post keeps the ORIGINAL text forever; a comment that
   * has since been edited or deleted would otherwise ship its superseded — or
   * tombstoned — body to somebody who never saw it. §13.1 clears the body on delete,
   * and a hydration path that re-issued it would undo that for every new joiner. The
   * following `edit` op restores the current text in the same batch, so nothing
   * flickers.
   *
   * ⚠ **Narrowed as one list, after assembly.** The synthesized posts go through
   * `narrowComments` with everything else rather than being filtered separately —
   * one narrowing site, which is what `sheetPermissions.ts` exists to keep.
   */
  commentStateFor(clientId: string): CommentOp[] {
    const grant = this.sheetGrantOf(clientId);
    const winners = this.comments.live(this.id);

    const superseded = new Set<string>();
    for (const op of winners) {
      // ⚠ A winning `edit` means the stored post's body is stale; a `delete` means it
      // must not be sent at all. Both are answered by emptying it.
      if (op.kind === "edit" || op.kind === "delete") superseded.add(op.commentId);
    }

    // ⚠⚠ **Every post is emitted from HERE, never from `winners`, and skipping the
    // ones that are still the winning op was a real leak.** A comment that was posted
    // and then DELETED keeps its `post` as the winner for `<id>` — the delete is a
    // different entity, `<id>:deleted` — so a branch that deferred to `winners` for
    // those handed out the tombstoned body in full. Caught by the delete test, which
    // is why that test asserts on the serialized batch rather than on a field.
    const posts: CommentOp[] = [];
    for (const [commentId, post] of this.commentPosts) {
      posts.push(superseded.has(commentId) ? { ...post, body: "" } : post);
    }
    // ...and the winning copy of any post we just emitted is dropped, so the client
    // is not asked to LWW an op against itself.
    const rest = winners.filter((w) => !(w.kind === "post" && this.commentPosts.has(w.commentId)));

    // ⚠ Posts FIRST. `applyRemote` drops an op for a comment it does not hold, so the
    // order is what makes the batch applicable at all — the same rule the sheet's
    // hydration follows for rows before cells.
    return narrowComments([...posts, ...rest], (op) => this.commentRowOf(op), grant);
  }

  /** The value an op is about to replace, or `undefined` if there was none. */
  private sheetValueBefore(op: SheetOp): unknown {
    if (op.kind !== "cell") return undefined;
    const { scope, id } = entityKey(op);
    return this.sheetCells.get(scope, id)?.value;
  }

  /**
   * Record one accepted op as §13.4 history.
   *
   * ⚠ **Only ACCEPTED ops.** A refused write did not happen, and a history that
   * showed attempts would be a different artefact — one that tells every reader
   * what their colleagues tried to do and were not allowed to.
   *
   * ⚠⚠ **The id is DERIVED from the op, not minted.** `(author, ts, entity)` is
   * unique by construction — LWW requires a distinct stamp per entity — so
   * recording the same op twice yields the same id and persistence can be
   * idempotent. A counter would produce a new id per restart and duplicate every
   * entry that was already on disk.
   *
   * ⚠ **`author` is the op's own author string, which is CLIENT-DECLARED.** The room
   * has no identity: `authorize` sees one and this class does not. So this is a
   * claim, exactly as `hello.identity` is, and the schema's own comment says every
   * surface rendering it must say so. **A deployment that authenticates should
   * replace it at the host, not here** — the room would have to be told, and telling
   * it would put an identity in a class that has deliberately never had one.
   */
  private recordHistory(op: SheetOp, before: unknown): void {
    const { id: entity } = entityKey(op);
    const entry: HistoryEntry = {
      id: `${op.author}:${op.ts}:${entity}`,
      sheetId: op.sheetId,
      at: this.cfg.now(),
      author: op.author,
      kind: op.kind === "cell" ? "cell" : op.kind === "rowDelete" ? "rowDelete" : "row",
      rowId: op.rowId,
      ...(op.kind === "cell" ? { columnId: op.columnId, before, after: op.value } : {}),
    };
    this.sheetHistory.push(entry);
    /**
     * ⚠ **Handed to the host BEFORE the cap trims it**, or the entries the cap drops
     * would never reach the store — a durable record that silently loses its oldest
     * half is the failure D16 named, arriving by a different route. The in-memory
     * list is a convenience for readers attached right now; the store is the record.
     */
    this.hooks.onSheetHistory?.(this.id, [entry]);
    if (this.sheetHistory.length > this.cfg.oplogLimit) {
      this.sheetHistory.splice(0, this.sheetHistory.length - this.cfg.oplogLimit);
    }
  }

  /**
   * §13.4's history, as ONE reader may see it.
   *
   * ⚠⚠ **`narrowHistory` is not optional and this is the only accessor.** History is
   * a second path to the same cell values — an entry carries what a cell held before
   * a change and after it — so handing an unnarrowed list to a socket would rebuild
   * the whole programme for a reader §14.2 filtered. There is deliberately no
   * `sheetHistory()` beside this, on `snapshot()` / `persistedSnapshot()`'s
   * precedent: the unnarrowed one is the dangerous one, so it does not exist as a
   * public name.
   */
  sheetHistoryFor(grant: Grant, sheetId?: string): HistoryEntry[] {
    const scoped = sheetId ? this.sheetHistory.filter((e) => e.sheetId === sheetId) : this.sheetHistory;
    return narrowHistory(scoped, grant);
  }

  /**
   * May this grant write this op?
   *
   * ⚠ A row op and a row DELETE are gated on the row axis only — there is no
   * column to check — but they still require a writing role and a visible row.
   * Deleting a row you cannot see would otherwise be the one write that ignored
   * the whole filter.
   */
  private maySheetWrite(grant: Grant, op: SheetOp): WriteRefusal {
    if (op.kind === "cell") {
      // ⚠ **Permission first, A5 second, and the order is a leak question.** Every
      // gate in `mayWrite` is about what this reader may know; the derived gate is
      // about what anybody may write. Running A5 first would answer "that column is
      // the engine's" about a cell whose row the reader may not see — a refusal that
      // confirms the row exists, which is the failure §2.6 orders the row gate
      // before the column gate to avoid.
      const permitted = mayWrite(grant, op);
      if (!permitted.ok) return permitted;
      return this.mayWriteDerived(op.sheetId, op.columnId);
    }
    // `mayWrite` needs a column; for row-shaped ops reuse its row and role gates
    // by asking about a column the grant is known to allow, when one exists.
    if (!roleMayWrite(grant)) return { ok: false, reason: "role" };
    return grant.rows.kind === "all" || grant.rows.ids.has(op.rowId)
      ? { ok: true }
      : { ok: false, reason: "row" };
  }

  /**
   * A5, enforced by the server rather than trusted to the client —
   * `docs/hosting.md` §2.3.
   *
   * ⚠ **What this buys, stated narrowly so it is not overclaimed.** A5 is a
   * CONVERGENCE invariant, not a permission: replicating a computed date makes two
   * clients that merely recalculated at different moments fight over it under LWW,
   * and whoever's packet arrives second "wins" a value neither person typed. The
   * failure this closes is therefore a client with a bug, an old version, or a
   * forgotten check — which is the failure that actually happens — and it closes it
   * for every client at once, so the screen and the wire cannot disagree per client.
   * A refusal is also REPORTED (invariant 8), so the bug is discoverable instead of
   * showing its author an edit that silently never landed.
   *
   * ⚠ **What it does NOT buy: this is not protection against a client that lies**,
   * because nothing here is a permission. The room believes the host's declaration
   * and no client's, which is the improvement; enforcing "only an Admin may change
   * which columns are derived" is a different question and the wire cannot ask it —
   * Manage's six roles arrive down-mapped to four, `admin` and `editor` both as
   * `editor` (`sheetPermissions.ts`), deliberately. Closing that would need a fifth
   * role or a structure capability on the wire, which is a bigger decision than this
   * gate and would touch `serverRole` on both sides.
   */
  private mayWriteDerived(sheetId: string, columnId: string): WriteRefusal {
    const declared = this.derivedColumns.get(sheetId);
    if (!declared) return { ok: false, reason: "columns-undeclared" };
    return declared.has(columnId) ? { ok: false, reason: "derived-column" } : { ok: true };
  }

  private applySheetOne(op: SheetOp): boolean {
    const stamp = { ts: op.ts, author: op.author };
    const { scope, id } = entityKey(op);
    switch (op.kind) {
      case "cell":
        return this.sheetCells.put(scope, id, op, stamp);
      case "row":
        return this.sheetRows.put(scope, id, op, stamp);
      case "rowDelete":
        return this.sheetRows.delete(scope, id, stamp, this.cfg.now());
    }
  }

  /** Sheet ops after `since`, narrowed for one reader. */
  sheetOpsSince(since: number, grant: Grant): SheetOp[] {
    const out: SheetOp[] = [];
    for (const e of this.sheetOplog) {
      if (e.clock <= since) continue;
      const kept = this.narrow(e.op, grant);
      if (kept) out.push(kept);
    }
    return out;
  }

  /**
   * Live sheet state, narrowed for one reader.
   *
   * ⚠ **The same narrowing function as `sheetOpsSince`**, which is the property
   * `sheetPermissions.ts` says the whole module exists to keep: if a snapshot and
   * the ops that follow it were filtered differently, a reader could assemble
   * from ops alone a row they were never sent.
   *
   * ⚠ **Cells of a deleted row are dropped.** A tombstoned row's cells survive in
   * the collection — that is what makes §13.4's restore possible — but serving
   * them would give the client cells with no row to attach them to.
   */
  sheetSnapshot(grant: Grant): SheetSnapshot {
    const out: SheetSnapshot = {};
    const rowsByScope = this.sheetRows.liveByScope();
    const cellsByScope = this.sheetCells.liveByScope();
    for (const scope of new Set([...Object.keys(rowsByScope), ...Object.keys(cellsByScope)])) {
      const rows = (rowsByScope[scope] ?? []).filter((op) => this.narrow(op, grant));
      const liveRowIds = new Set(rows.map((r) => r.rowId));
      const cells = (cellsByScope[scope] ?? []).filter(
        (op) => liveRowIds.has(op.rowId) && this.narrow(op, grant),
      );
      out[scope] = { rows, cells, derivedColumnIds: this.derivedIdsFor(scope, grant) };
    }
    return out;
  }

  /**
   * The declared derived ids for one sheet, as one reader may see them.
   *
   * ⚠ **Narrowed to their visible columns, on the same rule as the cells.** §14.2
   * promises a dynamic-view recipient is never told what to ignore, and a six-column
   * view whose snapshot names twelve derived ids has told them — twelve columns
   * exist, and here are the names of six they will never be shown. It is the same
   * leak as an unfiltered cell, in the one field that looks like configuration
   * rather than data.
   */
  private derivedIdsFor(sheetId: string, grant: Grant): string[] {
    const declared = this.derivedColumns.get(sheetId);
    if (!declared) return [];
    if (grant.columns.kind === "all") return [...declared];
    return [...declared].filter((id) => grant.columns.kind === "some" && grant.columns.ids.has(id));
  }

  /** One op for one reader, or null when they may not know it happened. */
  private narrow<T extends SheetOp>(op: T, grant: Grant): T | null {
    // A cell is filtered on both axes by the vendored filter; a row-shaped op has
    // no column, so only the row axis applies.
    //
    // ⚠ The verdict comes from `filterOp` and the op returned is the ORIGINAL, so
    // the generic survives. Returning `filterOp`'s value directly would widen a
    // `CellOp` to the structural `CellRef` the filter is defined over — which is
    // deliberate in that module (it predates this wire schema) and would quietly
    // erase the op's own type here.
    if (op.kind === "cell") return filterOp(op, grant) === null ? null : op;
    return grant.rows.kind === "all" || grant.rows.ids.has(op.rowId) ? op : null;
  }

  /**
   * Fan accepted sheet ops out, ONE PAYLOAD PER MEMBER.
   *
   * ⚠ This is the one place the sheet surface cannot reuse `broadcast()`: that
   * sends an identical frame to everyone, which for sheet ops would hand every
   * member the union of what any of them may see. A member whose narrowed list is
   * empty is sent nothing at all rather than an empty frame — an empty `sheetOp`
   * still says "something changed somewhere you cannot see".
   */
  private broadcastSheetOps(ops: SheetOp[], exceptClientId: string): void {
    for (const [clientId, m] of this.members) {
      if (clientId === exceptClientId) continue;
      const grant = this.sheetGrantOf(clientId);
      const mine = ops.map((op) => this.narrow(op, grant)).filter((op): op is SheetOp => op !== null);
      if (mine.length === 0) continue;
      m.conn.send({ t: "sheetOp", ops: mine, from: exceptClientId, clock: this.clock });
    }
  }

  // ── Snapshot + maintenance ────────────────────────────────────────────────

  // ── Draft: ordered delta chains (amalgative_draft spec.md §18) ─────────────

  /** The branches this drawing has, trunk first-created included. */
  draftBranches(): DraftBranch[] {
    return this.draft.branches();
  }

  /** The last `seq` on a branch, for a client deciding whether it is caught up. */
  draftHead(branch: string): number {
    return this.draft.head(branch);
  }

  /** A branch's own deltas after `since`, clamped. `null` when the branch is unknown. */
  draftSince(branch: string, since: number, limit?: number): DraftLogEntry[] | null {
    if (!this.draft.has(branch)) return null;
    return this.draft.since(branch, since, limit);
  }

  /**
   * Append one client's deltas to a branch and fan them out.
   *
   * ⚠⚠ **The room ORDERS; it does not apply, and it never merges.** There is no
   * `applyDraftOne` beside this because there is nothing to apply: a Draft delta is
   * a before/after entity set whose meaning is `spec.md` §18.3's table, and the only
   * place that table is evaluated is the client, in front of a drafter looking at the
   * geometry. A server-side resolution would be a second, disagreeing answer to the
   * same question — and the one Draft explicitly refuses (§18.6: *"'last write wins'
   * on geometry is a drawing nobody can trust"*).
   *
   * ⚠ **Fanned out to peers, never echoed to the pusher.** The pusher already has
   * these deltas in its own log; what it lacks is their `seq`, and it gets that from
   * the `draftLog` frame the host sends it directly.
   *
   * ⚠ **The room clock is NOT advanced.** That counter orders LWW ops and drives
   * `since`-based reconnect for markup rooms; a Draft chain has its own per-branch
   * `seq` and borrowing the room clock would make two unrelated orderings share a
   * number, so a markup op would appear to move a drawing's history forward.
   */
  applyDraftPush(
    fromClientId: string,
    branch: string,
    deltas: readonly DraftDelta[],
  ): DraftLogEntry[] | DraftRefusal {
    if (!this.draft.has(branch)) return "unknown-branch";
    const entries = this.draft.append(branch, deltas, fromClientId);
    if (entries.length === 0) return entries;
    this.broadcast(
      { t: "draftLog", branch, entries, head: this.draft.head(branch) },
      fromClientId,
    );
    // ⚠ Durable append happens HERE, as it happens — see `onDraftDeltas`.
    this.hooks.onDraftDeltas?.(this.id, entries);
    return entries;
  }

  /** Fork a chain (`plan.md` 7.2a). Broadcasts the new registry to everyone. */
  createDraftBranch(
    name: string,
    from: string,
    forkSeq: number,
    author: string,
  ): DraftBranch | DraftRefusal {
    const res = this.draft.createBranch(name, from, forkSeq, author, this.cfg.now());
    if (typeof res === "string") return res;
    // ⚠ Persisted before it is announced. A branch a client has been told about and
    // the store has not is a branch that vanishes on restart while somebody is
    // pushing to it — and those deltas would land on a chain nothing can reach.
    this.hooks.onDraftState?.(this.id, this.draft.snapshot());
    // ⚠ Broadcast to EVERYONE including the creator: a branch is shared state, and
    // the creator's own registry is only correct if it hears the same frame.
    this.broadcast({ t: "draftBranches", branches: this.draft.branches() });
    return res;
  }

  /**
   * One client's minting identity: its author TAG (§18.2, §18.5).
   *
   * ⚠⚠ **THE TAG IS PERSISTED BEFORE IT IS RETURNED, not at eviction**, and that is
   * the property to keep hold of. A tag riding only the room snapshot is lost to an
   * ungraceful crash, `nextTag` winds back, and the next drafter to ask is minted a
   * tag already in use — **two people sharing one id scope, which is the exact
   * collision tags exist to prevent, arriving through the back door.** So this fires
   * `onDraftState` synchronously, like `onSheetHistory` and for the same reason.
   *
   * ⚠ **This note was attached to `leaseDraftIds` and had to be moved rather than
   * deleted with it.** The reasoning was written about the id counter; it was always
   * equally true of the tag counter, and the tag is what is left. A durability
   * argument living on only one of two things it applies to is one deletion away
   * from being lost — and this one nearly was.
   *
   * ⚠ It granted a range too, "in one call and one write", on the argument that a
   * client holding a range with no tag is the case where drafters CAN collide. True,
   * and the conclusion inverted once the range went: the tag was always the half
   * doing the work, so granting it alone is not a weakening.
   */
  grantDraftIdentity(identity: string): { tag: string } {
    const tag = this.draft.assignTag(identity);
    this.hooks.onDraftState?.(this.id, this.draft.snapshot());
    return { tag };
  }

  /** Branches and tag assignments, for the store. Never part of `RoomSnapshot`. */
  draftState(): DraftSnapshot {
    return this.draft.snapshot();
  }

  /** True once this room has been used as a Draft room at all. */
  get draftInUse(): boolean {
    return this.draft.inUse;
  }

  /**
   * Seed Draft state from the store, before any client is served.
   *
   * ⚠ Separate from `hydrate(snapshot)` because it comes from a DIFFERENT place: the
   * append-only Draft tables rather than the room snapshot. A single hydrate taking
   * both would imply they share a lifetime, and the whole point is that they do not.
   */
  hydrateDraft(state: DraftSnapshot | undefined, entries: readonly DraftLogEntry[]): void {
    this.draft.hydrate(state, entries);
  }

  snapshot(): RoomSnapshot {
    const markups = this.markups.liveByScope();
    const layers: Record<string, Layer[]> = {};
    for (const [docId, reg] of this.layers) {
      const v = reg.get();
      if (v) layers[docId] = v;
    }
    const pages: Record<string, PageOp> = {};
    for (const [docId, reg] of this.pages) {
      const v = reg.get();
      if (v) pages[docId] = v;
    }
    return { room: this.id, markups, layers, pages, clock: this.clock };
  }

  /**
   * The room's state for STORAGE — including UNFILTERED sheet state.
   *
   * ⚠⚠ **Never send this to a client.** It is the whole sheet, every row and every
   * column, with no grant applied — which is exactly what persistence needs and
   * exactly what invariant 6 forbids putting on a socket. `snapshot()` above stays
   * the safe one and is unchanged, so the editor's existing paths cannot reach
   * this by accident; this method exists under a name nobody would use for a
   * `welcome` frame.
   *
   * ⚠ **This is `plan.md` A16's "the server hydrates only from its own store,
   * never from a client's file", read from the other end.** A client's `.ammg` is a
   * cache and may legitimately hold twelve of four hundred rows; if the server ever
   * treated a client payload as a snapshot, restoring from it would delete the 388
   * rows that client was never allowed to see. Persistence therefore reads from
   * here — the room's own authoritative state — and from nowhere else.
   */
  persistedSnapshot(): RoomSnapshot {
    const core = this.persistedWithoutTombstones();
    const tomb = this.markups.tombstonesByScope();
    return Object.keys(tomb).length ? { ...core, markupTombstones: tomb } : core;
  }

  private persistedWithoutTombstones(): RoomSnapshot {
    const base = this.snapshot();
    // ⚠ §13.1's comments are persisted HERE and never in `snapshot()`, for this
    // method's whole reason: they are unnarrowed, and a `welcome` carrying them would
    // hand every reader every comment in the room. ⚠ Computed before the early
    // return below — a room can hold comments and no sheet ops at all (somebody
    // commented on rows that arrived in an earlier snapshot), and returning `base`
    // first would have dropped them.
    const withComments = this.commentSnapshot();

    const rowsByScope = this.sheetRows.liveByScope();
    const cellsByScope = this.sheetCells.liveByScope();
    const scopes = new Set([...Object.keys(rowsByScope), ...Object.keys(cellsByScope)]);
    if (scopes.size === 0) return withComments;
    const sheet: SheetSnapshot = {};
    for (const scope of scopes) {
      sheet[scope] = {
        rows: rowsByScope[scope] ?? [],
        cells: cellsByScope[scope] ?? [],
        // Unfiltered, like everything else here — see this method's header.
        derivedColumnIds: [...(this.derivedColumns.get(scope) ?? [])],
      };
    }
    return { ...withComments, sheet };
  }

  /**
   * The comment half of `persistedSnapshot`, or the base untouched when there are
   * none — so a doc room's snapshot gains no empty key it never had.
   */
  private commentSnapshot(): RoomSnapshot {
    const base = this.snapshot();
    const ops = this.comments.live(this.id);
    if (ops.length === 0 && this.commentRow.size === 0) return base;
// ⚠ The POSTS are the durable record now; `identities` is read on hydration for
    // back-compat and deliberately never written again. A post carries the row and
    // the author that record held, plus the `at`, `parentId` and body a joiner needs.
    return { ...base, comments: { ops, posts: [...this.commentPosts.values()] } };
  }

  /**
   * Drop tombstones past the grace window. Call on an interval. Returns count.
   *
   * ⚠ Sweeps the sheet's rows too. Cells are NOT swept and have no tombstones by
   * design — `sheet.ts` records why there is no cell delete: clearing a cell is a
   * `cell` op with a null value, so it races like an edit and there is nothing to
   * expire.
   */
  sweep(): number {
    const cutoff = this.cfg.now() - this.cfg.tombstoneGraceMs;
    return this.markups.sweep(cutoff) + this.sheetRows.sweep(cutoff);
  }

  private layerReg(docId: string): Register<Layer[]> {
    let reg = this.layers.get(docId);
    if (!reg) {
      reg = new Register<Layer[]>();
      this.layers.set(docId, reg);
    }
    return reg;
  }
  private pageReg(docId: string): Register<PageOp> {
    let reg = this.pages.get(docId);
    if (!reg) {
      reg = new Register<PageOp>();
      this.pages.set(docId, reg);
    }
    return reg;
  }
}

// re-export so callers importing from room don't need lww directly
export { beats };
