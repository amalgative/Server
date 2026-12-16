/**
 * A scoped, entity-keyed LWW collection — the room's storage, without the
 * markups.
 *
 * `Room` held this inline as `Map<docId, Map<markupId, Cell<Markup>>>` plus a
 * parallel tombstone map. Nothing about that shape is markup-specific: it is
 * "entities of one kind, keyed by id, grouped by the thing they belong to,
 * resolved last-writer-wins, with tombstones swept after a grace window."
 *
 * ⚠ **This is `plan.md` A6 in `amalgative_manage`, taken literally**: "Reuse
 * `sync-core`… **Generalize the entity key; do not write a second engine.**"
 * Manage's rooms hold rows and cells rather than markups, and a second room
 * engine would mean two implementations of LWW, two tombstone policies and two
 * chances for a delayed delete to resurrect something. The scope is the doc for
 * the editor and the sheet for Manage; the entity id is the markup or the cell.
 *
 * ⚠ **Tombstones are a NESTED map, not a composite key.** The old code built
 * `docId + NUL + markupId` and split it back apart on sweep, which is why this
 * file's neighbour had five literal NUL bytes in it and could not be grepped.
 * A nested map has no separator to collide with and nothing to parse.
 */

import { applyLww, type Cell } from "./lww.ts";
import type { Stamp } from "@amalgative/protocol";

export class LwwCollection<T> {
  /** scope → entity id → cell (`value === null` is a tombstone). */
  private readonly byScope = new Map<string, Map<string, Cell<T>>>();
  /** scope → entity id → wall-ms the tombstone was written, for sweeping. */
  private readonly tombstones = new Map<string, Map<string, number>>();

  /** The cell map for a scope, created on demand. */
  private cells(scope: string): Map<string, Cell<T>> {
    let m = this.byScope.get(scope);
    if (!m) {
      m = new Map();
      this.byScope.set(scope, m);
    }
    return m;
  }

  /**
   * Write a value. Returns whether it WON its LWW race.
   *
   * ⚠ A winning put clears the entity's tombstone: the value is back, so the
   * record that it was deleted must not outlive it and get swept later.
   */
  put(scope: string, id: string, value: T, stamp: Stamp): boolean {
    const won = applyLww(this.cells(scope), id, value, stamp);
    if (won) this.tombstones.get(scope)?.delete(id);
    return won;
  }

  /**
   * The live value of one entity, or `undefined`.
   *
   * ⚠ **A tombstoned entity reads as ABSENT, not as `null`.** `Cell.value === null`
   * IS the tombstone, so returning it would hand a caller a deleted entity dressed
   * as a live one holding nothing — and the two mean different things everywhere
   * this collection is used.
   *
   * ⚠ **Added 2026-07-31 for §13.4's history**, which needs the value a write is
   * about to replace, and it is a READ accessor on purpose: this class is shared
   * with the editor's markup rooms, so anything that changed write behaviour here
   * would change a shipping product. `live(scope)` already exposes the same data in
   * bulk; this is the same answer for one id without scanning.
   */
  get(scope: string, id: string): T | undefined {
    const cell = this.byScope.get(scope)?.get(id);
    return cell && cell.value !== null ? (cell.value as T) : undefined;
  }

  /** Write a tombstone. `at` is wall-ms, injected — the room owns the clock. */
  delete(scope: string, id: string, stamp: Stamp, at: number): boolean {
    const won = applyLww(this.cells(scope), id, null, stamp);
    if (won) {
      let t = this.tombstones.get(scope);
      if (!t) {
        t = new Map();
        this.tombstones.set(scope, t);
      }
      t.set(id, at);
    }
    return won;
  }

  /** Seed a scope from persisted state, bypassing LWW (nothing to race). */
  hydrate(scope: string, entries: Iterable<[string, Cell<T>]>): void {
    const m = this.cells(scope);
    for (const [id, cell] of entries) m.set(id, cell);
  }

  /** Live (non-tombstoned) values per scope — what a snapshot carries. */
  liveByScope(): Record<string, T[]> {
    const out: Record<string, T[]> = {};
    for (const [scope, cells] of this.byScope) {
      const live: T[] = [];
      for (const c of cells.values()) if (c.value !== null) live.push(c.value);
      out[scope] = live;
    }
    return out;
  }

  /** Live values in one scope. */
  live(scope: string): T[] {
    const cells = this.byScope.get(scope);
    if (!cells) return [];
    const out: T[] = [];
    for (const c of cells.values()) if (c.value !== null) out.push(c.value);
    return out;
  }

  /**
   * Drop tombstones written at or before `cutoff`, and the cells they mark.
   *
   * ⚠ A tombstone whose cell is no longer a tombstone (a later put won) is
   * dropped WITHOUT removing the cell — the value is live again, and sweeping it
   * would delete data on a timer. The old inline version did this too; it is
   * stated here because it is the one branch that looks like a leak and is not.
   */
  sweep(cutoff: number): number {
    let n = 0;
    for (const [scope, entries] of this.tombstones) {
      const cells = this.byScope.get(scope);
      for (const [id, at] of entries) {
        if (at > cutoff) continue;
        const cell = cells?.get(id);
        if (cells && cell && cell.value === null) {
          cells.delete(id);
          n++;
        }
        entries.delete(id);
      }
      if (entries.size === 0) this.tombstones.delete(scope);
    }
    return n;
  }

  /**
   * Every tombstone still held, per scope, with the stamp that won and when it was
   * written — for PERSISTENCE. ⚠ Without this a restart forgot every deletion: the
   * snapshot carried only live values, so the first late `put` after a reload for a
   * markup somebody had deleted simply won, and the markup came back.
   */
  tombstonesByScope(): Record<string, { id: string; ts: number; author: string; at: number }[]> {
    const out: Record<string, { id: string; ts: number; author: string; at: number }[]> = {};
    for (const [scope, entries] of this.tombstones) {
      const cells = this.byScope.get(scope);
      const list: { id: string; ts: number; author: string; at: number }[] = [];
      for (const [id, at] of entries) {
        const cell = cells?.get(id);
        if (cell && cell.value === null) list.push({ id, ts: cell.stamp.ts, author: cell.stamp.author, at });
      }
      if (list.length) out[scope] = list;
    }
    return out;
  }

  /** Restore persisted tombstones, bypassing LWW like `hydrate`. They sweep on their ORIGINAL time. */
  hydrateTombstones(scope: string, entries: Iterable<{ id: string; ts: number; author: string; at: number }>): void {
    const cells = this.cells(scope);
    let t = this.tombstones.get(scope);
    if (!t) {
      t = new Map();
      this.tombstones.set(scope, t);
    }
    for (const e of entries) {
      cells.set(e.id, { value: null, stamp: { ts: e.ts, author: e.author } });
      t.set(e.id, e.at);
    }
  }

  /**
   * How many LIVE (non-tombstoned) entities there are, across every scope.
   *
   * ⚠ Added for a Huddle's per-document markup count (`spec.md` §63.5 in Redline). A
   * read accessor, like `get` — this class is shared with every room kind, and counting
   * must never allocate the arrays `liveByScope` builds, because the count is asked for on
   * every change a Huddle reports.
   */
  get liveCount(): number {
    let n = 0;
    for (const cells of this.byScope.values()) for (const c of cells.values()) if (c.value !== null) n++;
    return n;
  }

  /** Whether an entity currently has an active delete tombstone. */
  isTombstoned(scope: string, id: string): boolean {
    return this.tombstones.get(scope)?.has(id) ?? false;
  }

  /** Count of tombstones awaiting sweep — for tests and metrics. */
  get tombstoneCount(): number {
    let n = 0;
    for (const entries of this.tombstones.values()) n += entries.size;
    return n;
  }
}
