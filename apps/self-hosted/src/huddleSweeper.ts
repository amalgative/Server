/**
 * The retention sweeper — `docs/HUDDLE.md` §A8, §A11 step 8.
 *
 * Hourly, and once at boot: every FINISHED Huddle whose `purgeAt` has arrived is purged,
 * leaving a tombstone so a late link answers `410 purged` rather than "not found".
 *
 * ⚠⚠ THIS DELETES USER DATA. The rules it rests on, and where each one lives:
 *
 * - **Which Huddles** — `isDueForPurge` (storage): FINISHED only, `purgeAt <= now`,
 *   never an OPEN or FINISHING one, never a tombstone again. The sweeper uses it to pick
 *   candidates, and the store RE-CHECKS it inside the purge transaction
 *   (`onlyIfDue`). ⚠ That re-check is the guard, not the pre-filter: a host who reopens
 *   a Huddle between the listing and its purge has cleared `purgeAt`, and only the
 *   transaction sees that.
 * - **Which blobs** — reference-counted inside the same transaction (the store's job).
 *   A drawing another Huddle still uses survives.
 * - **Live rooms** — a room still in the `RoomManager` would be written straight back
 *   to disk by the next eviction or shutdown, undoing the purge. So after each purge its
 *   rooms are DISCARDED from memory without saving (`RoomManager.discardWhere`).
 *   ⚠ Discard comes AFTER the purge, never before: before it, the Huddle is still
 *   FINISHED, so a stale client could re-join in the gap and re-hydrate the room.
 *   After it, the authorizer refuses every room of a purged Huddle.
 */

import {
  RETENTION_ACTOR,
  isDueForPurge,
  isRoomOfHuddle,
  type HuddleCapableStore,
} from "@amalgative/storage";

/** The part of `RoomManager` the sweeper needs — so a test can pass a fake. */
export interface LiveRooms {
  discardWhere(pred: (roomId: string) => boolean, message: string, code?: "huddle_purged"): string[];
}

export interface SweepResult {
  /** Huddle ids purged by this sweep. */
  purged: string[];
  /** Blob keys released by this sweep, across every Huddle it purged. */
  released: string[];
  /** Huddles whose purge threw. Rolled back; tried again next sweep. */
  failed: { huddleId: string; error: string }[];
}

/** What a disconnected member is told. The wire code is `huddle_purged`, fatal — so a
 *  client can say "this Huddle was deleted" rather than "you are not allowed in". */
export const PURGED_MESSAGE = "this Huddle was deleted";

export async function sweepHuddles(
  store: HuddleCapableStore,
  now: number,
  opts: { rooms?: LiveRooms; signal?: AbortSignal } = {},
): Promise<SweepResult> {
  const out: SweepResult = { purged: [], released: [], failed: [] };
  for (const h of await store.listHuddles()) {
    /* Stopped (the server is closing its store): finish the Huddle in hand, start no other. */
    if (opts.signal?.aborted) break;
    if (!isDueForPurge(h, now)) continue;
    try {
      const released = await store.purgeHuddle(h.id, { at: now, by: RETENTION_ACTOR, onlyIfDue: true });
      if (released === null) continue; // no longer due — reopened, or purged by someone else
      out.purged.push(h.id);
      out.released.push(...released);
      opts.rooms?.discardWhere((roomId) => isRoomOfHuddle(roomId, h.id), PURGED_MESSAGE, "huddle_purged");
    } catch (e) {
      /* ⚠ One Huddle that will not purge must not keep every other one past its date. */
      out.failed.push({ huddleId: h.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  out.released.sort();
  return out;
}

export const HOURLY_MS = 60 * 60_000;

/**
 * Sweep now, then every `intervalMs` (default hourly). Returns a stop function whose
 * promise settles once no sweep is running — ⚠ AWAIT it before closing the store, or an
 * in-flight sweep purges against a closed database.
 *
 * ⚠ The timer is `unref()`'d: a sweeper must never be what keeps a server process alive.
 * ⚠ Overlapping sweeps are skipped, not queued — a sweep still running when the next
 * tick arrives means the next one would find the same work.
 */
export function startSweeper(
  store: HuddleCapableStore,
  opts: {
    intervalMs?: number;
    rooms?: LiveRooms;
    now?: () => number;
    log?: (line: string) => void;
    onSweep?: (r: SweepResult) => void;
  } = {},
): () => Promise<void> {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? ((line: string) => console.error(line));
  const stop = new AbortController();
  let running: Promise<void> | null = null;

  const tick = (): void => {
    if (running || stop.signal.aborted) return;
    running = sweepOnce().finally(() => { running = null; });
  };
  const sweepOnce = async (): Promise<void> => {
    try {
      const r = await sweepHuddles(store, now(), { rooms: opts.rooms, signal: stop.signal });
      if (r.purged.length) log(`[huddles] retention purged ${r.purged.length} Huddle(s), released ${r.released.length} blob(s)`);
      for (const f of r.failed) log(`[huddles] retention could not purge ${f.huddleId}: ${f.error}`);
      opts.onSweep?.(r);
    } catch (e) {
      log(`[huddles] retention sweep failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const timer = setInterval(tick, opts.intervalMs ?? HOURLY_MS);
  timer.unref();
  tick();
  return async () => {
    stop.abort();
    clearInterval(timer);
    await running;
  };
}
