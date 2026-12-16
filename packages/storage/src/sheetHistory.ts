/**
 * Where §13.4's history is kept — `amalgative_manage` D16, which makes this side
 * authoritative.
 *
 * ⚠⚠ **APPEND-ONLY, and that is the whole design.** A history entry is an immutable
 * fact: nothing edits one, nothing deletes one, and re-recording the same entry is a
 * no-op because its id is derived from the op that caused it. Everything below
 * follows from that.
 *
 * ⚠⚠ **It is NOT the op log and must never be built on it.** `RoomStore` prunes
 * `oplog` up to the snapshot clock every time a room saves, because the op log's job
 * is letting a reconnecting client catch up. A history built there would truncate at
 * an interval nobody chose while looking complete — the fact that decided D16.
 *
 * ⚠ **Nor is it the room SNAPSHOT.** A snapshot is rewritten wholly on every save,
 * and the room holds only a capped window of history in memory, so writing the
 * snapshot's copy would silently destroy everything older than the cap. This is the
 * same trap the `.ammg` writer avoids with `INSERT OR IGNORE`, and for the same
 * reason — a save quietly discarding the older half of a record is the worst thing
 * either side could do, and it looks exactly like nothing happening.
 *
 * ⚠ **Nothing here narrows.** Every read hands back what the room recorded, because
 * a store has no reader to narrow for. `Room.sheetHistoryFor(grant)` is where
 * §14.2 applies, and a host that serves from this interface without going through a
 * grant hands over every value in the room.
 */

import { HistoryEntrySchema, type HistoryEntry } from "@amalgative/protocol";

export interface SheetHistoryStore {
  /**
   * Add entries. ⚠ **Idempotent by entry id** — the room derives that id from
   * `(author, ts, entity)`, so replaying the same op writes nothing new.
   */
  appendHistory(roomId: string, entries: readonly HistoryEntry[]): Promise<void>;
  /**
   * The newest `limit` entries for a room, newest first.
   *
   * ⚠ **Bounded, and the TOTAL comes back with them.** A caller that received a
   * silent window would present a partial record as a whole one, which is the
   * failure §13.4 exists to prevent. Both numbers travel together so a surface can
   * say what it is not showing.
   */
  historyFor(roomId: string, opts?: { sheetId?: string; limit?: number; before?: number }): Promise<{
    entries: HistoryEntry[];
    total: number;
  }>;
}

/** How many entries a read hands back when the caller does not say. */
export const DEFAULT_HISTORY_PAGE = 500;

/** In-memory — tests, and any host without a durable store. */
export class MemorySheetHistoryStore implements SheetHistoryStore {
  /** roomId → entry id → entry. ⚠ Keyed by ID so appending is idempotent. */
  private readonly byRoom = new Map<string, Map<string, HistoryEntry>>();

  async appendHistory(roomId: string, entries: readonly HistoryEntry[]): Promise<void> {
    let room = this.byRoom.get(roomId);
    if (!room) {
      room = new Map();
      this.byRoom.set(roomId, room);
    }
    for (const e of entries) {
      // ⚠ Validated on the way IN. An entry that will not parse must not become a
      // row nobody can read back — this is the authoritative record.
      const parsed = HistoryEntrySchema.parse(e);
      // ⚠ `has` first: the FIRST write of an id wins, so a replay cannot rewrite
      // history. An immutable fact that can be overwritten is not one.
      if (!room.has(parsed.id)) room.set(parsed.id, parsed);
    }
  }

  async historyFor(
    roomId: string,
    opts: { sheetId?: string; limit?: number; before?: number } = {},
  ): Promise<{ entries: HistoryEntry[]; total: number }> {
    const all = [...(this.byRoom.get(roomId)?.values() ?? [])].filter(
      (e) =>
        (opts.sheetId === undefined || e.sheetId === opts.sheetId) &&
        (opts.before === undefined || e.at < opts.before),
    );
    // ⚠ Newest first, and the tie-break is the id so two entries from one commit
    // come back in a stable order rather than whatever the map iterated.
    all.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
    return { entries: all.slice(0, opts.limit ?? DEFAULT_HISTORY_PAGE), total: all.length };
  }
}
