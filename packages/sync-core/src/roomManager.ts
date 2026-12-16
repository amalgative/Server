/**
 * Owns the live set of Rooms for one process. Creates rooms on first join,
 * hydrates them from storage, evicts them (after persisting) when they go idle,
 * and sweeps tombstones on an interval. Both the self-hosted server and a cloud
 * session-server use this — they differ only in the `RoomStore` + auth wrapped
 * around it.
 */
import type {
  DraftLogEntry,
  DraftSnapshot,
  ErrorCode,
  HistoryEntry,
  RoomSnapshot,
} from "@amalgative/protocol";
import { Room, DEFAULT_ROOM_CONFIG, type RoomConfig, type RoomHooks } from "./room.ts";

/** The persistence surface the manager needs — a subset of storage's RoomStore. */
export interface RoomPersistence {
  loadSnapshot(roomId: string): Promise<RoomSnapshot | null>;
  saveSnapshot(roomId: string, snapshot: RoomSnapshot): Promise<void>;
  /**
   * §13.4's history — `amalgative_manage` D16. **Optional**, so a store that
   * predates it keeps working and simply keeps no history.
   *
   * ⚠ **Appended as it happens, NOT at snapshot time.** A room holds only a capped
   * window in memory, so waiting for the save would silently drop everything older
   * than the cap — the truncation D16 exists to avoid, arriving by a different
   * route. ⚠ And it must not go in the snapshot itself: a snapshot is rewritten
   * whole, and the oplog beside it is pruned on every save.
   */
  appendHistory?(roomId: string, entries: readonly HistoryEntry[]): Promise<void>;
  /**
   * Draft's durable half — `amalgative_draft` spec.md §18. **Optional**, on
   * `appendHistory`'s precedent, so a store that predates Draft keeps working and
   * simply hosts no drawings.
   *
   * ⚠ **Appended as it happens, never at snapshot time**, for `appendHistory`'s
   * reason with a sharper edge: these deltas ARE the drawing's version history, and
   * `putDraftState` guards an id counter whose loss re-hands ordinals a client is
   * still spending.
   */
  appendDraft?(roomId: string, entries: readonly DraftLogEntry[]): Promise<void>;
  loadDraft?(roomId: string): Promise<DraftLogEntry[]>;
  putDraftState?(roomId: string, state: DraftSnapshot): Promise<void>;
  loadDraftState?(roomId: string): Promise<DraftSnapshot | null>;
}

export interface RoomManagerConfig extends RoomConfig {
  /** Persist + evict a room this long after its last member leaves (ms). */
  idleEvictMs: number;
  /** Tombstone sweep interval (ms). 0 disables the timer. */
  sweepIntervalMs: number;
  /**
   * A room's own tombstone grace, overriding `tombstoneGraceMs`. `Infinity` = never swept.
   * ⚠ For a Huddle's rooms: a client offline past the grace, holding a queued `put` for a
   * markup somebody deleted, RESURRECTS it on reconnect — so those rooms keep their
   * tombstones for their whole life (§C3), and are removed whole when the Huddle is purged.
   */
  graceFor?: (roomId: string) => number;
}

export const DEFAULT_MANAGER_CONFIG: RoomManagerConfig = {
  ...DEFAULT_ROOM_CONFIG,
  idleEvictMs: 60_000,
  sweepIntervalMs: 60_000,
};

export class RoomManager {
  private readonly rooms = new Map<string, Room>();
  private readonly evictTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly store: RoomPersistence;
  private readonly cfg: RoomManagerConfig;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(store: RoomPersistence, cfg: RoomManagerConfig = DEFAULT_MANAGER_CONFIG) {
    this.store = store;
    this.cfg = cfg;
    if (cfg.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepAll(), cfg.sweepIntervalMs);
      // Don't keep the process alive just to sweep.
      this.sweepTimer.unref?.();
    }
  }

  /** Expose the backing persistence store for capability checks (e.g., chat). */
  getPersistence(): RoomPersistence {
    return this.store;
  }

  /** Get (or create + hydrate) a room. */
  async get(roomId: string): Promise<Room> {
    const existing = this.rooms.get(roomId);
    if (existing) {
      this.cancelEvict(roomId);
      return existing;
    }
    const hooks: RoomHooks = {
      onOps: (id) => this.markDirty(id),
      // ⚠ Sheet ops must dirty the room too. Without this line a sheet room was
      // never dirty, so `scheduleEvict` skipped its save and an idle room lost
      // every row and cell. See `RoomHooks.onSheetOps`.
      onSheetOps: (id) => this.markDirty(id),
      /**
       * ⚠ **Persisted immediately, and NOT by marking the room dirty.** Dirt is for
       * the snapshot, which is written on eviction; history that waited for that
       * would be lost with the room if the process stopped first, and would already
       * have been trimmed by the in-memory cap. An authoritative record is written
       * when it happens.
       *
       * ⚠ **A failed write is swallowed on purpose** — the alternative is an
       * unhandled rejection inside an op handler, and `ws-host` HANGS on one of
       * those: the client waits forever for a reply that is never sent. Losing a
       * history entry is bad; wedging the connection that produced it is worse, and
       * the entry is still in the room's memory for readers attached now.
       */
      onSheetHistory: (id, entries) => {
        void this.store.appendHistory?.(id, entries)?.catch(() => {});
      },
      /**
       * ⚠ Persisted immediately and NOT by marking the room dirty — `onSheetHistory`'s
       * rule. A failed write is swallowed for the same reason: `ws-host` hangs on an
       * unhandled rejection inside a message handler.
       */
      onDraftDeltas: (id, entries) => {
        void this.store.appendDraft?.(id, entries)?.catch(() => {});
      },
      onDraftState: (id, state) => {
        void this.store.putDraftState?.(id, state)?.catch(() => {});
      },
      onEmpty: (id) => this.scheduleEvict(id),
    };
    const grace = this.cfg.graceFor?.(roomId);
    const room = new Room(roomId, grace === undefined ? this.cfg : { ...this.cfg, tombstoneGraceMs: grace }, hooks);
    const snap = await this.store.loadSnapshot(roomId);
    if (snap) room.hydrate(snap);
    /**
     * ⚠ **Draft state is hydrated from its OWN tables, not from the snapshot.** It
     * has a different lifetime: the snapshot is rewritten whole on eviction, while
     * these are append-only and written as they happen. A store without the Draft
     * methods yields nothing here and the room simply hosts no drawing.
     */
    if (this.store.loadDraft) {
      const [state, entries] = await Promise.all([
        this.store.loadDraftState?.(roomId) ?? Promise.resolve(null),
        this.store.loadDraft(roomId),
      ]);
      if (state || entries.length) room.hydrateDraft(state ?? undefined, entries);
    }
    this.rooms.set(roomId, room);
    return room;
  }

  /**
   * A LIVE room's snapshot, synchronously; `null` when the room is not loaded (its stored
   * snapshot is then current). ⚠ Synchronous on purpose: a Huddle's finish must take it in
   * the same turn it can prove no op is still waiting to apply (`writeGateNow`).
   */
  liveSnapshot(roomId: string): RoomSnapshot | null {
    return this.rooms.get(roomId)?.persistedSnapshot() ?? null;
  }

  /**
   * A LIVE room's markup count and roster, or `null` when the room is not loaded (its
   * stored snapshot is then current, and nobody is in it). For a Huddle's §63.5 counts.
   *
   * ⚠ The roster is the UNNARROWED one (`Room.roster`). That is safe only because the
   * caller reads it for a DOCUMENT room, which has no sheet grants; never hand it to a
   * sheet-room socket (`rosterFor` is that path).
   */
  liveCounts(roomId: string): { markups: number; roster: ReturnType<Room["roster"]> } | null {
    const room = this.rooms.get(roomId);
    return room ? { markups: room.markupCount, roster: room.roster() } : null;
  }

  has(roomId: string): boolean {
    return this.rooms.has(roomId);
  }

  /** Number of live (loaded, not-yet-evicted) rooms. */
  size(): number {
    return this.rooms.size;
  }

  /** Snapshot of live rooms for an admin view: id, member count, roster. */
  describe(): { id: string; members: number; roster: ReturnType<Room["roster"]> }[] {
    return [...this.rooms.values()].map((r) => ({ id: r.id, members: r.memberCount, roster: r.roster() }));
  }

  /** Force-disconnect a member from a room (admin kick). */
  kick(roomId: string, clientId: string): boolean {
    return this.rooms.get(roomId)?.kick(clientId) ?? false;
  }

  /**
   * Persist a room's current state immediately.
   *
   * ⚠ **`persistedSnapshot()`, not `snapshot()`, and that distinction was a data
   * loss bug.** `snapshot()` is the socket-safe markup-only one; the sheet state
   * lives only on `persistedSnapshot()`. It carried a loud warning about never
   * reaching a client, and the direction it exists FOR — storage — was left calling
   * the other method, so every row and cell of a sheet room was dropped on save.
   *
   * ⚠ Identical output for a doc room, which is why the editor's path is unchanged:
   * `persistedSnapshot()` returns `snapshot()` verbatim when the room holds no
   * sheets.
   */
  async persist(roomId: string): Promise<void> {
    const room = this.rooms.get(roomId);
    if (room) await this.store.saveSnapshot(roomId, room.persistedSnapshot());
  }

  /**
   * Drop every live room matching `pred` WITHOUT persisting it, disconnecting its
   * members with `message`. Returns the room ids dropped.
   *
   * ⚠⚠ For data that has been DELETED from storage — a purged Huddle (`docs/HUDDLE.md`
   * §A8). Every other way out of this map saves: eviction writes a dirty room, and
   * `shutdown()` writes EVERY live room, dirty or not. So a purge that left a room live
   * here would be undone by the next restart, which writes the room's snapshot straight
   * back — the purge reporting success and the data coming back on its own.
   * ⚠ Members are disconnected so their sockets cannot keep the discarded `Room`
   * object alive and writing through its hooks.
   */
  discardWhere(pred: (roomId: string) => boolean, message: string, code?: ErrorCode): string[] {
    const dropped: string[] = [];
    for (const [roomId, room] of [...this.rooms]) {
      if (!pred(roomId)) continue;
      this.cancelEvict(roomId);
      this.dirty.delete(roomId);
      this.rooms.delete(roomId);
      for (const m of room.roster()) room.kick(m.clientId, message, code);
      dropped.push(roomId);
    }
    return dropped;
  }

  private dirty = new Set<string>();
  private markDirty(roomId: string): void {
    this.dirty.add(roomId);
  }

  private scheduleEvict(roomId: string): void {
    this.cancelEvict(roomId);
    const timer = setTimeout(async () => {
      const room = this.rooms.get(roomId);
      if (!room || room.memberCount > 0) return; // someone re-joined
      if (this.dirty.has(roomId)) {
        // ⚠ `persistedSnapshot()` — see `persist()`. This is the call site that
        // actually loses data in production, because eviction is the ordinary way a
        // room is saved; `persist()` is only reached on shutdown or by an admin.
        await this.store.saveSnapshot(roomId, room.persistedSnapshot());
        this.dirty.delete(roomId);
      }
      this.rooms.delete(roomId);
      this.evictTimers.delete(roomId);
    }, this.cfg.idleEvictMs);
    timer.unref?.();
    this.evictTimers.set(roomId, timer);
  }

  private cancelEvict(roomId: string): void {
    const t = this.evictTimers.get(roomId);
    if (t) {
      clearTimeout(t);
      this.evictTimers.delete(roomId);
    }
  }

  private sweepAll(): void {
    for (const room of this.rooms.values()) room.sweep();
  }

  /** Persist every live room + stop timers (graceful shutdown). */
  async shutdown(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const t of this.evictTimers.values()) clearTimeout(t);
    this.evictTimers.clear();
    await Promise.all([...this.rooms.keys()].map((id) => this.persist(id)));
  }
}
