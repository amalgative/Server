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
  ResourceCalendarOp,
  RecurrenceOp,
  ColumnOp,
  ScenarioOp,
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
  allows,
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

/**
 * May this reader know anybody's resource calendar at all — Sequence §4.1, wire 1.1.0?
 *
 * ⚠⚠ **Only a reader who sees the WHOLE sheet: every row, and the team.** A calendar sits on no
 * row, so the row gate every other sheet op passes through cannot be asked about it — and what
 * it carries is a named person's working days and leave, which moves the dates of every task
 * they drive, including rows a dynamic-view recipient was never shown. §14.2 promises such a
 * recipient never sees "the other rows … or each other"; a colleague's leave is both. So a
 * narrowed grant is neither sent a calendar nor allowed to write one, and the test is the two
 * facts only MEMBERSHIP produces (`permissionModel.ts`'s member grant: `rows: ALL`,
 * `seesRoster: true`) — never the role, which a view recipient can also hold as `editor`.
 *
 * ⚠ **Fails closed**: `DENY_ALL` answers no, so a member nobody granted sees no calendars.
 */
function mayKnowCalendars(grant: Grant): boolean {
  return grant.rows.kind === "all" && grant.seesRoster;
}

/**
 * May this reader know a recurring task's pattern — Sequence 0.6.5, wire 1.2.0?
 *
 * ⚠⚠ **The row rule, and then the rest of the series.** A pattern is ABOUT its summary row, so a
 * reader who may not see that row is never told it — the rule every row op follows. But the row
 * rule is not enough on its own, because the value is not narrowable: it lists the OCCURRENCE row
 * ids and restates their dates, duration and count, and the server passes it through unparsed. A
 * dynamic view's rows are matched one by one on their own cells (`matchingRowIds`, no hierarchy),
 * so a recipient who sees the summary routinely does not see every occurrence — and the pattern
 * would tell them those rows exist and when they fall, which is what §14.2 withholds. Columns the
 * same: the pattern restates the Start and Duration a column-narrowed view may hide.
 *
 * So the test is: every row (which includes the summary) and every column. Only membership
 * issues that (`permissionModel.ts`'s member grant). ⚠ Unlike `mayKnowCalendars` the roster is
 * NOT asked: a pattern is about rows, not people.
 *
 * ⚠ **Gated on the GRANT, never on the value**, deliberately. Asking "are all of THIS pattern's
 * occurrences visible" would let one version through and withhold the next, leaving the reader
 * holding a stale pattern the room no longer has — a disagreement nothing would ever repair.
 *
 * What a narrowed reader loses: the repeat mark and the pattern editor. Every occurrence they
 * may see still reaches them as an ordinary row with its cells, which is Sequence's own
 * degradation for a peer that cannot read the kind. ⚠ Fails closed: `DENY_ALL` answers no.
 */
function mayKnowRecurrences(grant: Grant): boolean {
  return grant.rows.kind === "all" && grant.columns.kind === "all";
}

/**
 * May this grant WRITE a column definition — Sequence 0.6.5, wire 1.3.0?
 *
 * ⚠⚠ **Full members only: every row and every column** — `mayKnowRecurrences`' test, for a
 * different reason. Reading a column is narrowed per column (`Room.narrow`), but WRITING one
 * changes the sheet for everybody: a retype re-reads every row's value, a column formula computes
 * on every row (§3.6, including `CHILDREN()` over rows the writer may not see), a delete takes
 * every row's value with it, and `after` places the column among columns a column-narrowed writer
 * was never shown. None of that can be narrowed to the writer's view, so a dynamic-view recipient
 * — even one holding `editor` — may not do it.
 *
 * ⚠ The role is asked separately (`roleMayWrite`), and a refusal for either says `role`: the
 * writer lacks the standing to change the sheet's structure, and the reason says only that.
 * ⚠ Fails closed: `DENY_ALL` answers no.
 */
function mayWriteColumns(grant: Grant): boolean {
  return grant.rows.kind === "all" && grant.columns.kind === "all";
}

/**
 * May this reader know a shared scenario — Sequence 0.6.6, wire 1.4.0? And, with a writing role,
 * write one?
 *
 * ⚠⚠ **Full members only: every row and every column**, read AND write. A scenario is a COPY of the
 * schedule — every row, every column, the settings and the patterns — passed through as an opaque
 * value the server cannot narrow, so a reader narrowed on EITHER axis would be handed exactly what
 * §14.2 withholds from them. So it is withheld whole, by every path (`narrow`, which the live
 * fan-out, the reconnect delta and the welcome all run), and a write from such a grant is refused
 * `role`. Its conversation follows the same rule (`narrowComments`).
 *
 * ⚠ Reading does not ask the role: a viewer member sees the whole schedule, so they may see a
 * colleague's scenario too. ⚠ The roster is not asked (unlike calendars): a scenario is about rows.
 * ⚠ Fails closed: `DENY_ALL` answers no.
 */
function mayKnowScenarios(grant: Grant): boolean {
  return grant.rows.kind === "all" && grant.columns.kind === "all";
}

/**
 * Sequence's `identityOf` (`src/sync/client.ts`), byte for byte: the person an `author` names — the
 * text before its LAST `#`, which is the per-session suffix (`<identity>#<session>`). An author with
 * no `#`, or one only at the start, is the identity whole.
 */
export function identityOf(author: string): string {
  const at = author.lastIndexOf("#");
  return at > 0 ? author.slice(0, at) : author;
}

/**
 * The most one `scenario` op may weigh, serialised, before the room refuses it `too-large`.
 *
 * ⚠ Sequence never sends a part over 256 KiB (`SCENARIO_OP_MAX_BYTES`, half the frame limit), so
 * this never refuses a Sequence write. It caps what the room is asked to KEEP: a winning part is
 * held in memory, persisted with the room and served in every full member's welcome, so a write
 * that only just fits the socket's 512 KiB `maxPayload` is not one to keep. 448 KiB leaves the
 * frame's own envelope room under that limit. Measured on the op as received, in UTF-8 bytes.
 */
export const SCENARIO_OP_REFUSE_BYTES = 448 * 1024;

/** UTF-8 length of a string without allocating it — Sequence's `utf8Bytes`. */
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** Kinds that travel in a frame of their own — `sheetOpFrames`. */
function travelsAlone(op: SheetOp): op is ResourceCalendarOp | RecurrenceOp | ScenarioOp {
  return op.kind === "resourceCalendar" || op.kind === "recurrence" || op.kind === "scenario";
}

/**
 * Split sheet ops into the frames they travel in: every `column` op in ONE frame FIRST, then
 * everything else but calendars, recurrences and scenarios in ONE frame, in order, then each
 * `resourceCalendar`, `recurrence` and `scenario` op in a frame of its OWN, in the order they came —
 * `[columns?, rest?, ...alone]`.
 *
 * ⚠⚠ **A scenario part (wire 1.4.0) alone, for two reasons at once** — Sequence's `travelsAlone`: a
 * peer that predates the kind drops the whole frame naming it, and a part can weigh 256 KiB, so two
 * in one frame could pass the 512 KiB frame limit, over which a socket is CLOSED rather than told.
 *
 * ⚠⚠ **Columns first (wire 1.3.0), and apart, mirroring Sequence's `sendSheetFrames`.** First,
 * because a column must reach a reader before the cells written to it — on a live fan-out and in
 * the reconnect delta alike, where a delete is then known before its cells are offered. Apart,
 * because a peer that predates the kind drops the whole frame naming it, and must keep every row
 * and cell. All of a batch's columns share one frame, in order, so a column placed `after` another
 * added in the same batch arrives behind it.
 *
 * ⚠⚠ **This is the compatibility rule for wire 1.1.0, and it is Sequence's rule mirrored**
 * (`transport.ts` `sendSheetFrames`). A Sequence build that predates the kind validates a
 * `sheetOp` frame with a discriminated union that does not know it, so the WHOLE frame fails
 * and is dropped — with every cell and row inside it. Kept apart, an older client loses the
 * calendar it could not have applied anyway, and nothing else. The reconnect delta is where
 * this bites: it gathers every missed op into one array, and a client that was offline for an
 * afternoon would otherwise lose the afternoon over one person's leave.
 *
 * ⚠ Empty frames are never produced — an empty `sheetOp` still says "something changed".
 */
export function sheetOpFrames(ops: readonly SheetOp[]): SheetOp[][] {
  // ⚠ Wire 1.2.0's `recurrence` follows the same rule, mirroring Sequence's `sendSheetFrames`.
  // It also lands the pattern AFTER the occurrence rows and cells it describes.
  const columns = ops.filter((op) => op.kind === "column");
  const rest = ops.filter((op) => op.kind !== "column" && !travelsAlone(op));
  const alone = ops.filter(travelsAlone);
  return [
    ...(columns.length > 0 ? [columns] : []),
    ...(rest.length > 0 ? [rest] : []),
    ...alone.map((op) => [op]),
  ];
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
  /**
   * One past the clock of the newest op either log has FORGOTTEN — so a reconnect whose `since` is
   * at least `oldestClock - 1` is answered completely by the logs, and any older `since` gets a full
   * snapshot (`join`).
   *
   * ⚠⚠ **The invariant: every op with a clock above `oldestClock - 1` that a reconnecting client
   * still needs is in `oplog` or `sheetOplog`.** Both logs must move it when they trim
   * (`forgetThrough`). Until 2026-10-21 only the markup log did, so a sheet room never moved it off
   * its starting value: after `oplogLimit` sheet ops, a client reconnecting from before the trimmed
   * entries was sent a DELTA silently missing them — and, believing itself caught up, never asked
   * for anything else.
   *
   * ⚠ Only ever moves FORWARD (two logs share it), and it is about what was dropped, not about the
   * oldest entry left: a clock with no entry (a comment ticks the clock and logs nothing) is not a
   * gap in coverage.
   */
  private oldestClock = 1;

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
   * Each person's own calendar per sheet — Sequence §4.1, wire 1.1.0. The winning
   * `resourceCalendar` op per `(sheetId, resourceId)`.
   *
   * ⚠ **A THIRD collection, for the reason rows and cells are two.** The vendored key is
   * `resourceCalendar:<resourceId>`, and a row id may itself be that string; sharing `sheetRows`
   * would let a contrived row and a calendar overwrite each other. The key is byte-for-byte
   * Sequence's and cannot be changed to dodge it.
   *
   * ⚠ **A removal is a PUT of `value: null`, never a tombstone.** Sequence's op says "null
   * removes the calendar" and races like any write, so the removal is the winning value — kept,
   * persisted and served, so a joiner learns the calendar is gone. A tombstone would be swept
   * after the grace window and a late, older set would then bring the calendar back.
   */
  private readonly sheetCalendars = new LwwCollection<ResourceCalendarOp>();
  /**
   * Each recurring task's pattern per sheet — Sequence 0.6.5, wire 1.2.0. The winning
   * `recurrence` op per `(sheetId, summary rowId)`.
   *
   * ⚠ **A fourth collection, for `sheetCalendars`' reason**: the key is `recurrence:<rowId>`,
   * and a row id may be that string (and a cell key `<rowId>:<columnId>` may spell it too).
   *
   * ⚠ **A removal is a PUT of `value: null`, never a tombstone** — same reason as calendars: a
   * late, older set must not bring a stopped pattern back once a tombstone is swept.
   */
  private readonly sheetRecurrences = new LwwCollection<RecurrenceOp>();
  /**
   * Each column's shared definition per sheet — Sequence 0.6.5's live column sync, wire 1.3.0.
   * The winning `column` op per `(sheetId, columnId)`.
   *
   * ⚠ **A fifth collection, for `sheetCalendars`' reason**: the key is `column:<columnId>`, and a
   * row id may be that string (and a cell key `<rowId>:<columnId>` spells it for row `column`).
   * ⚠ Not named `sheetColumns`: that is the A5 declaration frame (`setDerivedColumns`), a
   * different thing.
   *
   * ⚠ **A delete is a PUT of `value: null`, never a tombstone** — a late, older add must not bring
   * a deleted column back once a tombstone is swept. Kept forever, like a calendar's removal.
   */
  private readonly sheetColumnDefs = new LwwCollection<ColumnOp>();
  /**
   * Each shared scenario's PARTS per sheet — Sequence 0.6.6, wire 1.4.0. The winning `scenario` op
   * per `(sheetId, scenarioId:part)`; part 0 is the header.
   *
   * ⚠ **A sixth collection, for `sheetCalendars`' reason**: the key is `scenario:<id>:<part>`, and a
   * row id may be that string (and a cell key `<rowId>:<columnId>` spells it for row `scenario:<id>`).
   *
   * ⚠ **A `null` is a PUT, never a tombstone, and is never swept** — a null header is a scenario
   * UNSHARED, a null row part is rows cleared. Kept as the winner so a joiner learns the unshare and
   * a late, older share cannot bring the scenario back. A null is a few dozen bytes; the parts that
   * weigh are the live ones, at most one per entity.
   */
  private readonly sheetScenarios = new LwwCollection<ScenarioOp>();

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
      // Wire 1.1.0's calendars, when the snapshot has any — absent in one persisted before
      // the kind existed, which is why the key is optional.
      const calendars = state.calendars ?? [];
      this.sheetCalendars.hydrate(
        sheetId,
        calendars.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      // Wire 1.2.0's recurrences, likewise optional.
      const recurrences = state.recurrences ?? [];
      this.sheetRecurrences.hydrate(
        sheetId,
        recurrences.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      // Wire 1.3.0's column definitions, likewise optional — deletes (`value: null`) included.
      const columns = state.columns ?? [];
      this.sheetColumnDefs.hydrate(
        sheetId,
        columns.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      // Wire 1.4.0's shared scenarios, likewise optional — null headers and null parts included.
      const scenarios = state.scenarios ?? [];
      this.sheetScenarios.hydrate(
        sheetId,
        scenarios.map(
          (op) => [entityKey(op).id, { value: op, stamp: { ts: op.ts, author: op.author } }] as const,
        ),
      );
      // ⚠ And the room's Lamport clock must observe them, or the first write after
      // a restart is stamped BEHIND the state it is editing and silently loses.
      for (const op of [...state.rows, ...state.cells, ...calendars, ...recurrences, ...columns, ...scenarios]) {
        this.lamport.observe(op.ts);
      }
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
      const dropped = this.oplog.splice(0, drop);
      this.forgetThrough(dropped[dropped.length - 1]!.clock);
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

  /**
   * The logs no longer hold the op at `clock` or anything before it: a reconnect from before it
   * must get a snapshot. Forward only — see `oldestClock`.
   */
  private forgetThrough(clock: number): void {
    this.oldestClock = Math.max(this.oldestClock, clock + 1);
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
   *
   * ⚠⚠ **`identity` is the writer's VERIFIED identity, when the host has one** — what an
   * authorizer vouched for at join (`AuthResult.identity` in `ws-host`), never a client's word.
   * Only a shared scenario's sharer check reads it (`not-sharer`). Absent, the room falls back to
   * the person the op's own `author` names (`identityOf`) — CLIENT-DECLARED, like every `author`
   * this room records (`recordHistory` says the same) — which stops an honest colleague's client
   * from editing a scenario it did not share, and stops nobody who forges an author.
   */
  applySheetOps(
    fromClientId: string,
    ops: SheetOp[],
    grant: Grant,
    identity?: string,
  ): { accepted: SheetOp[]; refused: { op: SheetOp; reason: WriteRefusal }[] } {
    const accepted: SheetOp[] = [];
    const refused: { op: SheetOp; reason: WriteRefusal }[] = [];
    for (const op of ops) {
      const verdict = this.maySheetWrite(grant, op, identity);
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
        // ⚠⚠ **At most ONE op-log entry per scenario part.** A part weighs up to 256 KiB, the whole
        // scenario is re-encoded on every edit while it is shared, and the log keeps `oplogLimit`
        // (5000) entries — a sharer editing for an afternoon would otherwise pin gigabytes of
        // superseded parts in memory and replay every version of them to a reconnecting member. An
        // op only reaches here by WINNING its entity, so the entry it replaces could only ever lose
        // to it: a delta carrying just the newer one concludes exactly what both would have.
        // ⚠ It does NOT move `oldestClock`: the hole it leaves is covered by the newer entry, which
        // sits later in the log, so the trim (`forgetThrough`) reaches the newer one only after it
        // has passed the hole — coverage still means "every op a reconnect needs is in the log".
        if (op.kind === "scenario") this.dropSupersededScenarioEntry(op);
        this.sheetOplog.push({ clock, op });
        // ⚠ A calendar is not §13.4 history: an entry is ABOUT a row (`rowId` is required and
        // narrowing runs on it), the kinds are a vendored enum that has no calendar, and a
        // calendar sits on no row. It still takes a clock tick and an op-log slot, so a
        // reconnecting member catches up on it.
        // ⚠ Nor is a recurrence (wire 1.2.0): §13.4's kinds are a vendored enum without it, and
        // the occurrence rows and cells it describes are recorded as themselves.
        // ⚠ Nor is a column definition (wire 1.3.0): §13.4's entries are about a ROW (`rowId` is
        // required and narrowing runs on it), and a column sits on none. Sheet-level history
        // ("columns added or retyped") is Sequence's own, not this room's.
        // ⚠ Nor is a shared scenario (wire 1.4.0): it is a COPY of the schedule, not a change to it,
        // and §13.4's entries are about a live row. Adopting one is ordinary row and cell ops, which
        // are recorded as themselves.
        if (op.kind !== "resourceCalendar" && op.kind !== "recurrence" && op.kind !== "column" && op.kind !== "scenario") {
          this.recordHistory(op, before);
        }
        accepted.push(op);
      }
    }
    if (this.sheetOplog.length > this.cfg.oplogLimit) {
      // ⚠ Coverage moves with the trim — `oldestClock`. Without this a reconnect from before the
      // dropped entries got a delta that silently lacked them.
      const dropped = this.sheetOplog.splice(0, this.sheetOplog.length - this.cfg.oplogLimit);
      this.forgetThrough(dropped[dropped.length - 1]!.clock);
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

  /**
   * Remove the op-log entry of the scenario part this op has just superseded, if the log still
   * holds one — see `applySheetOps`. ⚠ Removing from the middle leaves the log's clocks with a
   * hole, which `sheetOpsSince` does not mind: it replays every entry above `since`, and the hole
   * is an op nobody needs.
   */
  private dropSupersededScenarioEntry(op: ScenarioOp): void {
    const i = this.sheetOplog.findIndex(
      (e) =>
        e.op.kind === "scenario" &&
        e.op.sheetId === op.sheetId &&
        e.op.scenarioId === op.scenarioId &&
        e.op.part === op.part,
    );
    if (i >= 0) this.sheetOplog.splice(i, 1);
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
  private recordHistory(
    op: Exclude<SheetOp, ResourceCalendarOp | RecurrenceOp | ColumnOp | ScenarioOp>,
    before: unknown,
  ): void {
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
  private maySheetWrite(grant: Grant, op: SheetOp, identity?: string): WriteRefusal {
    if (op.kind === "cell") {
      // ⚠ **Permission first, A5 second, and the order is a leak question.** Every
      // gate in `mayWrite` is about what this reader may know; the derived gate is
      // about what anybody may write. Running A5 first would answer "that column is
      // the engine's" about a cell whose row the reader may not see — a refusal that
      // confirms the row exists, which is the failure §2.6 orders the row gate
      // before the column gate to avoid.
      const permitted = mayWrite(grant, op);
      if (!permitted.ok) return permitted;
      // ⚠ A value for a DELETED column or DELETED row is refused (`column-deleted` /
      // `row-deleted`) — not stored, not relayed, not in the op-log, and said back to its author.
      // Sequence's delete takes the column's or row's values with it and every receiver drops a
      // later one; storing it would hand it back on restore/reconnect and relay it to peers who
      // would discard it. Asked after permission, so it is only ever said about entities this
      // writer may see. A NEWER add lifts it.
      if (this.isColumnDeleted(op.sheetId, op.columnId)) return { ok: false, reason: "column-deleted" };
      if (this.isRowDeleted(op.sheetId, op.rowId)) return { ok: false, reason: "row-deleted" };
      return this.mayWriteDerived(op.sheetId, op.columnId);
    }
    // `mayWrite` needs a column; for row-shaped ops reuse its row and role gates
    // by asking about a column the grant is known to allow, when one exists.
    if (!roleMayWrite(grant)) return { ok: false, reason: "role" };
    // ⚠ A calendar has no row to ask about — see `mayKnowCalendars`. ⚠ Refused as `role`, not
    // `row`: "row" would tell a dynamic-view recipient that rows exist beyond their view, which
    // is the fact §14.2 withholds. They lack the standing to edit a person's calendar, and the
    // reason says only that.
    if (op.kind === "resourceCalendar") {
      return mayKnowCalendars(grant) ? { ok: true } : { ok: false, reason: "role" };
    }
    // ⚠ A pattern rewrites a whole series — it re-dates, adds and removes occurrence rows — so
    // writing one needs the standing to know one (`mayKnowRecurrences`). ⚠ Refused as `role`
    // whether or not the summary row is in the writer's view: answering `row` for one and `role`
    // for the other would say which ids are in it, and neither answer says more than "not yours".
    if (op.kind === "recurrence") {
      return mayKnowRecurrences(grant) ? { ok: true } : { ok: false, reason: "role" };
    }
    // ⚠ A column definition changes the sheet for everybody — `mayWriteColumns`. Refused as `role`
    // whether or not the column is in the writer's view, for the recurrence rule's reason.
    if (op.kind === "column") {
      if (!mayWriteColumns(grant)) return { ok: false, reason: "role" };
      // ⚠ A5 for definitions: a DELETE of a column the engine owns is nobody's to make —
      // Sequence's `validateColumnOp` refuses it at every receiver, and the room refuses it here
      // so no receiver has to. Asked AFTER the permission gates, as for a cell. ⚠ Fails closed:
      // a delete in a sheet whose derived set was never declared is `columns-undeclared`, as a
      // cell is — the room cannot tell whether the column is the engine's. (Sequence declares on
      // every connect, before its queue drains.) An add, rename, retype or move is not refused
      // here: the declared set is ids, not roles, and re-roling is the receivers' gate.
      if (op.value === null) return this.mayWriteDerived(op.sheetId, op.columnId);
      return { ok: true };
    }
    // ⚠ A shared scenario — `mayWriteScenario`, after the role gate above.
    if (op.kind === "scenario") return this.mayWriteScenario(grant, op, identity);
    return grant.rows.kind === "all" || grant.rows.ids.has(op.rowId)
      ? { ok: true }
      : { ok: false, reason: "row" };
  }

  /**
   * May this writer write this part of a shared scenario — Sequence 0.6.6, wire 1.4.0? The role
   * has already been asked (`maySheetWrite`). Then, in this order:
   *
   *  1. **A full member** (`mayKnowScenarios`) — else `role`, whatever the op says, for the
   *     recurrence rule's reason: a narrowed reader is never told scenarios exist, and `role` says
   *     only "not yours to change".
   *  2. **The sharer.** A header that SHARES (part 0, non-null) must name its writer as the sharer
   *     — `value.sharedBy` equal to the writer's identity — or anyone could share a scenario in a
   *     colleague's name and have it shown as theirs. And while the scenario IS shared (its winning
   *     header is non-null), any op on ANY of its parts, a header or an unshare included, from
   *     anybody but the identity that header names, is refused: only the sharer edits or unshares
   *     it (spec §4.10). Both `not-sharer`. Once unshared (a null header), the id is free again.
   *  3. **Size** — over `SCENARIO_OP_REFUSE_BYTES` is `too-large`, the last question: it is about
   *     the write, not the writer, and is only said to somebody who may make one.
   *
   * ⚠ The writer's identity is the VERIFIED one the host passed in, else the person the op's
   * `author` names — see `applySheetOps`. ⚠ The current header is read whatever its stamp: a
   * scenario somebody else is sharing is not one to race them for, even with a newer write.
   */
  private mayWriteScenario(grant: Grant, op: ScenarioOp, identity: string | undefined): WriteRefusal {
    if (!mayKnowScenarios(grant)) return { ok: false, reason: "role" };
    const writer = identity ?? identityOf(op.author);
    if (op.part === 0 && op.value !== null && op.value.sharedBy !== writer) {
      return { ok: false, reason: "not-sharer" };
    }
    const header = this.sheetScenarios.get(op.sheetId, `scenario:${op.scenarioId}:0`);
    // ⚠ Fails closed on a header whose `sharedBy` is not a string — no stored header can be one
    // (the rule above refused it), but a value nobody can match is nobody's to change.
    if (header !== undefined && header.value !== null && header.value.sharedBy !== writer) {
      return { ok: false, reason: "not-sharer" };
    }
    if (utf8Bytes(JSON.stringify(op)) > SCENARIO_OP_REFUSE_BYTES) return { ok: false, reason: "too-large" };
    return { ok: true };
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
  /**
   * Is this column's winning definition a delete (`value: null`)? A column the room holds no op
   * for is NOT deleted — every column that predates wire 1.3.0 is one of those.
   */
  private isColumnDeleted(sheetId: string, columnId: string): boolean {
    return this.sheetColumnDefs.get(sheetId, `column:${columnId}`)?.value === null;
  }

  private isRowDeleted(sheetId: string, rowId: string): boolean {
    return this.sheetRows.isTombstoned(sheetId, rowId);
  }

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
      case "resourceCalendar":
        // ⚠ A put even when `value` is null — see `sheetCalendars`: the removal is a value.
        return this.sheetCalendars.put(scope, id, op, stamp);
      case "recurrence":
        // ⚠ The same: "stopped repeating" is a value, not a tombstone.
        return this.sheetRecurrences.put(scope, id, op, stamp);
      case "column":
        // ⚠ The same: a deleted column is a value, kept so an older add cannot resurrect it.
        return this.sheetColumnDefs.put(scope, id, op, stamp);
      case "scenario":
        // ⚠ The same: an unshare (null header) and a cleared part (null) are values, kept so an
        // older share cannot resurrect them.
        return this.sheetScenarios.put(scope, id, op, stamp);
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
   *
   * ⚠ **So are cells of a deleted COLUMN** (wire 1.3.0) — a column whose winning op has
   * `value: null`. Sequence's delete takes the column's values with it, as a row delete
   * takes the row's cells; serving them would hand a joiner values for a column nobody
   * can see. They survive underneath, so a newer add brings them back as a row restore
   * does.
   */
  sheetSnapshot(grant: Grant): SheetSnapshot {
    const out: SheetSnapshot = {};
    const rowsByScope = this.sheetRows.liveByScope();
    const cellsByScope = this.sheetCells.liveByScope();
    const columnDefsByScope = this.sheetColumnDefs.liveByScope();
    // ⚠ Columns through the SAME `narrow` as the live fan-out and the delta, and their scopes
    // only where this reader is served at least one — a sheet holding nothing but columns this
    // reader may not know does not appear to them at all.
    const columnsByScope: Record<string, ColumnOp[]> = {};
    for (const [scope, ops] of Object.entries(columnDefsByScope)) {
      const mine = ops.map((op) => this.narrow(op, grant)).filter((op): op is ColumnOp => op !== null);
      if (mine.length > 0) columnsByScope[scope] = mine;
    }
    // ⚠ Calendars only for a reader who may know them — and their scopes too, so a sheet
    // holding nothing but calendars does not appear at all to a reader who may not.
    const calendarsByScope = mayKnowCalendars(grant) ? this.sheetCalendars.liveByScope() : {};
    const recurrencesByScope = mayKnowRecurrences(grant) ? this.sheetRecurrences.liveByScope() : {};
    // ⚠ Shared scenarios through the SAME `narrow` (full members only), and their scopes only where
    // this reader is served at least one. A cleared ROW part (`null`, part > 0) is left out: it
    // carries nothing a joiner needs, and every winner the room relays later beats it anyway. A
    // null HEADER is served — it is how a joiner learns a scenario was unshared.
    const scenariosByScope: Record<string, ScenarioOp[]> = {};
    for (const [scope, ops] of Object.entries(this.sheetScenarios.liveByScope())) {
      const mine = ops
        .filter((op) => op.part === 0 || op.value !== null)
        .map((op) => this.narrow(op, grant))
        .filter((op): op is ScenarioOp => op !== null);
      if (mine.length > 0) scenariosByScope[scope] = mine;
    }
    for (const scope of new Set([
      ...Object.keys(rowsByScope),
      ...Object.keys(cellsByScope),
      ...Object.keys(calendarsByScope),
      ...Object.keys(columnsByScope),
      ...Object.keys(scenariosByScope),
    ])) {
      const rows = (rowsByScope[scope] ?? []).filter((op) => this.narrow(op, grant));
      const liveRowIds = new Set(rows.map((r) => r.rowId));
      // ⚠ Read from the UNNARROWED winners: a delete hides its cells whoever is reading.
      const deletedColumnIds = new Set(
        (columnDefsByScope[scope] ?? []).filter((op) => op.value === null).map((op) => op.columnId),
      );
      const cells = (cellsByScope[scope] ?? []).filter(
        (op) => liveRowIds.has(op.rowId) && !deletedColumnIds.has(op.columnId) && this.narrow(op, grant),
      );
      const columns = columnsByScope[scope] ?? [];
      const calendars = calendarsByScope[scope] ?? [];
      // ⚠ A pattern follows its summary row, like a cell: only for a reader who may know
      // patterns at all, and only while that row is LIVE — a deleted task's pattern has no row to
      // sit on (it survives in the collection, so §13.4's restore brings it back with the row).
      // ⚠ Its scopes are NOT added to the set above: with no live row there is nothing to serve.
      const recurrences = (recurrencesByScope[scope] ?? []).filter((op) => liveRowIds.has(op.rowId));
      const scenarios = scenariosByScope[scope] ?? [];
      out[scope] = {
        rows,
        cells,
        derivedColumnIds: this.derivedIdsFor(scope, grant),
        // ⚠ No key at all when empty: a sheet without calendars serves exactly what it did
        // before wire 1.1.0.
        ...(calendars.length > 0 ? { calendars } : {}),
        ...(recurrences.length > 0 ? { recurrences } : {}),
        // ⚠ Deletes included (`value: null`), so a joiner learns them; no key when empty.
        ...(columns.length > 0 ? { columns } : {}),
        // ⚠ Unshares included (a null header); no key when empty, and none at all for a narrowed
        // reader.
        ...(scenarios.length > 0 ? { scenarios } : {}),
      };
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
    // A calendar has no row axis to narrow on: the whole sheet, or nothing.
    if (op.kind === "resourceCalendar") return mayKnowCalendars(grant) ? op : null;
    // A pattern: its summary row and the rest of the series, or nothing — `mayKnowRecurrences`.
    if (op.kind === "recurrence") return mayKnowRecurrences(grant) ? op : null;
    // A column definition: on the COLUMN axis, and redacted for a column-narrowed reader.
    if (op.kind === "column") return this.narrowColumn(op, grant) as T | null;
    // A shared scenario: a copy of every row and column — a full member, or nothing.
    if (op.kind === "scenario") return mayKnowScenarios(grant) ? op : null;
    return grant.rows.kind === "all" || grant.rows.ids.has(op.rowId) ? op : null;
  }

  /**
   * One column definition for one reader — wire 1.3.0. Part of `narrow`, so the live fan-out, the
   * reconnect delta and the welcome all run it.
   *
   * ⚠⚠ **The column axis decides, and nothing else.** A reader is told a column exists — added,
   * changed or deleted — only if their grant allows every column or names this one. A
   * dynamic-view recipient never learns a column they were not shown exists, by any path. The row
   * axis is not asked: a definition sits on no row.
   *
   * ⚠ **A reader of EVERY column gets the op untouched**, the stored object itself.
   *
   * ⚠⚠ **A column-narrowed reader gets a REDACTED copy** (never the stored op, which stays whole):
   *
   *  - **`formula` is withheld — fail closed.** A column formula (§3.6) names other columns by
   *    NAME (`[Budget]@row`, and inside `CHILDREN()`/`SUM()`), so passing it through would tell
   *    the reader that a column they were not shown exists and what it is called — the fact §14.2
   *    withholds — and the server cannot tell which names are safe without parsing a language
   *    that is Sequence's, not this server's. So the whole field goes, whatever it says. Sequence's
   *    `ColumnSchema.formula` is optional and a column without one still parses, so the reader
   *    keeps the column and loses only its formula (their engine computes nothing for it; the
   *    values they may see still arrive as cells). Checked against Sequence 0.6.5's `ColumnSchema`:
   *    no OTHER field can name a column — `validation` is required / unique / min / max /
   *    pattern (a regex on this column's own value) / restrictToListValues, and the `options` read
   *    today are a dropdown's `values`, `symbolSet`, `symbol` and a currency. ⚠ `options` is an
   *    open record; if Sequence ever stores a column reference there, it must be withheld here
   *    too.
   *  - **`after` is rewritten when it names a column this reader may not know**, to the nearest
   *    column before it that they may (`visibleAnchor`) — or dropped, which Sequence reads as "no
   *    position" (an existing column stays put, a new one goes last). Passing it through would
   *    name the hidden column.
   *
   * ⚠ A full member (rows ALL, columns ALL) is the only writer (`mayWriteColumns`), so nobody who
   * receives a redacted copy can write it back.
   */
  private narrowColumn(op: ColumnOp, grant: Grant): ColumnOp | null {
    if (!allows(grant.columns, op.columnId)) return null;
    if (grant.columns.kind === "all") return op;
    let out: ColumnOp = op;
    if (op.value !== null && "formula" in op.value) {
      const { formula: _withheld, ...value } = op.value;
      out = { ...out, value };
    }
    if (typeof op.after === "string" && !allows(grant.columns, op.after)) {
      const { after: _hidden, ...rest } = out;
      const anchor = this.visibleAnchor(op.sheetId, op.after, grant);
      out = anchor === undefined ? rest : { ...rest, after: anchor };
    }
    return out;
  }

  /**
   * The nearest column before `hiddenId` that this reader may know, walking the stored winners'
   * `after` chain: a column id, `null` when the chain reaches the start of the sheet (so the
   * column is first of the ones they see), or `undefined` — "no position" — when the chain breaks
   * (a column the room holds no op for, a delete, which carries no `after`, an op with no
   * position) or loops (concurrent moves can leave one).
   *
   * ⚠ The CURRENT winners, not the ones in force when the op was written: the delta replays old
   * ops against today's layout, and a stale anchor would be a worse guess. Columns have no stored
   * order key (Sequence's known limit), so this is a best placement, never a promise — and
   * Sequence handles an absent or unknown anchor.
   */
  private visibleAnchor(sheetId: string, hiddenId: string, grant: Grant): string | null | undefined {
    const seen = new Set<string>([hiddenId]);
    let current = hiddenId;
    for (;;) {
      const stored = this.sheetColumnDefs.get(sheetId, `column:${current}`);
      if (stored === undefined || stored.after === undefined) return undefined;
      if (stored.after === null) return null;
      if (allows(grant.columns, stored.after)) return stored.after;
      if (seen.has(stored.after)) return undefined;
      seen.add(stored.after);
      current = stored.after;
    }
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
      // ⚠ Columns first in a frame of their own, calendars, recurrences and scenario parts each
      // alone after the rest — `sheetOpFrames`. A batch with none of them is one frame, exactly as
      // before; an empty `mine` produces no frame at all.
      for (const frame of sheetOpFrames(mine)) {
        m.conn.send({ t: "sheetOp", ops: frame, from: exceptClientId, clock: this.clock });
      }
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
    const calendarsByScope = this.sheetCalendars.liveByScope();
    const recurrencesByScope = this.sheetRecurrences.liveByScope();
    const columnsByScope = this.sheetColumnDefs.liveByScope();
    const scenariosByScope = this.sheetScenarios.liveByScope();
    const scopes = new Set([
      ...Object.keys(rowsByScope),
      ...Object.keys(cellsByScope),
      ...Object.keys(calendarsByScope),
      ...Object.keys(recurrencesByScope),
      ...Object.keys(columnsByScope),
      ...Object.keys(scenariosByScope),
    ]);
    if (scopes.size === 0) return withComments;
    const sheet: SheetSnapshot = {};
    for (const scope of scopes) {
      const calendars = calendarsByScope[scope] ?? [];
      const recurrences = recurrencesByScope[scope] ?? [];
      const columns = columnsByScope[scope] ?? [];
      const scenarios = scenariosByScope[scope] ?? [];
      sheet[scope] = {
        rows: rowsByScope[scope] ?? [],
        cells: cellsByScope[scope] ?? [],
        // Unfiltered, like everything else here — see this method's header.
        derivedColumnIds: [...(this.derivedColumns.get(scope) ?? [])],
        // ⚠ Persisted with the rows and cells, or a restart forgot every calendar the room
        // had relayed. Optional, so a sheet without any writes what it always wrote.
        ...(calendars.length > 0 ? { calendars } : {}),
        // ⚠ Every pattern, a deleted task's included (unfiltered, like the cells), so a restart
        // keeps what a restore would need. Optional, as above.
        ...(recurrences.length > 0 ? { recurrences } : {}),
        // ⚠ Every column definition, deletes included and UNNARROWED (this is the server's own
        // store, never a socket), with its stamp — or a restart forgot every column, and a delete
        // with it, so an older add could resurrect one. Optional, as above.
        ...(columns.length > 0 ? { columns } : {}),
        // ⚠ Every scenario part, null headers AND null parts, unnarrowed and with its stamp — or a
        // restart forgot every shared scenario, and every unshare with it, so an older share could
        // bring one back. Optional, as above.
        ...(scenarios.length > 0 ? { scenarios } : {}),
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
