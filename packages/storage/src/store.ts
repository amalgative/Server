/**
 * The persistence contract every room host uses. `RoomManager` needs only
 * `loadSnapshot` + `saveSnapshot` (RoomPersistence); the fuller interface adds a
 * durable op-log append (so an ungraceful crash loses at most the un-persisted
 * tail) and blob storage for the source PDFs.
 *
 * Three implementations ship:
 *   memory  — tests / ephemeral rooms
 *   sqlite  — self-hosted default; on-disk, schema mirrors `.amed`
 *   cloud   — Postgres (snapshots/tenants) + Redis (hot op-log/routing) + S3 (blobs)
 */
import type { DraftLogEntry, DraftSnapshot, MarkupOp, RoomSnapshot } from "@amalgative/protocol";

/**
 * Draft's durable half — `amalgative_draft` spec.md §18.
 *
 * ⚠⚠ **Its own surface, and deliberately NOT the oplog or the snapshot.** The oplog
 * is deleted up to the snapshot clock on every save because it is a catch-up buffer;
 * the snapshot is rewritten whole and only on eviction. Draft's deltas are the
 * drawing's version HISTORY and its id counter must never move backwards, so neither
 * carrier is safe. This mirrors `sheet_history`, which exists for the same reason.
 *
 * ⚠ **Optional on `RoomStore`**, so a store written before Draft keeps working and
 * simply hosts no drawings — the arrangement `appendHistory?` already uses.
 */
export interface DraftStore {
  /** Append accepted deltas. Append-only: never pruned, never rewritten. */
  appendDraft(roomId: string, entries: readonly DraftLogEntry[]): Promise<void>;
  /** Every delta the room holds, any branch, for hydration. */
  loadDraft(roomId: string): Promise<DraftLogEntry[]>;
  /** Replace the branch registry + id counter. Written on lease and on fork. */
  putDraftState(roomId: string, state: DraftSnapshot): Promise<void>;
  loadDraftState(roomId: string): Promise<DraftSnapshot | null>;
}

export interface RoomStore {
  /** Latest persisted snapshot for a room, or null if it has none yet. */
  loadSnapshot(roomId: string): Promise<RoomSnapshot | null>;
  /** Replace the room's snapshot (checkpoint). */
  saveSnapshot(roomId: string, snapshot: RoomSnapshot): Promise<void>;
  /** Append accepted ops to a durable log (crash-recovery tail). May no-op. */
  appendOps(roomId: string, ops: MarkupOp[], clock: number): Promise<void>;
  /** Ops with clock > `since` from the durable log (crash recovery / audit). */
  opsSince(roomId: string, since: number): Promise<MarkupOp[]>;
  /** Store the source PDF (or a snapshot blob) under a key. */
  putBlob(key: string, bytes: Uint8Array): Promise<void>;
  getBlob(key: string): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

/** A store that also hosts Draft drawings. */
export type DraftCapableStore = RoomStore & DraftStore;

/** Does this store host Draft rooms? Narrowing, so a caller cannot forget the check. */
export function hasDraftStore(store: RoomStore): store is DraftCapableStore {
  return typeof (store as Partial<DraftStore>).appendDraft === "function";
}
