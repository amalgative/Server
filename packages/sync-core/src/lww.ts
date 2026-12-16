/**
 * Last-writer-wins primitives. A `Stamp` is a Lamport clock + a stable author
 * id; `beats` gives the total order used everywhere in the room:
 *
 *   a beats b  ⇔  a.ts > b.ts  ∨  (a.ts == b.ts ∧ a.author > b.author)
 *
 * Lamport (not wall-clock) timestamps make the order causal and immune to client
 * clock skew; the author tie-break makes it deterministic across replicas, so
 * two session-servers replaying the same ops reach the same state.
 */
import type { Stamp } from "@amalgative/protocol";

/** Total order on stamps: is `a` strictly newer than `b`? */
export function beats(a: Stamp, b: Stamp): boolean {
  if (a.ts !== b.ts) return a.ts > b.ts;
  return a.author > b.author;
}

/**
 * A single LWW cell. `value === null` is a TOMBSTONE (deleted) — kept so a
 * delayed `put` that lost the race can't resurrect the value. Tombstones are
 * swept by the Room after a grace window.
 */
export interface Cell<T> {
  value: T | null;
  stamp: Stamp;
}

/**
 * Apply an incoming (value, stamp) to a cell map keyed by id. Returns whether
 * the write was accepted (i.e. it beat what was there). `null` value = delete.
 */
export function applyLww<T>(
  cells: Map<string, Cell<T>>,
  key: string,
  value: T | null,
  stamp: Stamp,
): boolean {
  const cur = cells.get(key);
  if (cur && !beats(stamp, cur.stamp)) return false;
  cells.set(key, { value, stamp });
  return true;
}

/** A whole-value LWW register (used for a doc's layer list + page order). */
export class Register<T> {
  private cell: Cell<T> | null = null;

  /** Returns true if the write won. */
  set(value: T, stamp: Stamp): boolean {
    if (this.cell && !beats(stamp, this.cell.stamp)) return false;
    this.cell = { value, stamp };
    return true;
  }

  get(): T | null {
    return this.cell ? this.cell.value : null;
  }

  stamp(): Stamp | null {
    return this.cell ? this.cell.stamp : null;
  }
}

/**
 * A monotonic Lamport clock. The server keeps one per room to stamp its own
 * bookkeeping and to advance past any client stamp it observes, so causality is
 * preserved even across reconnects.
 */
export class Lamport {
  private t: number;
  constructor(start = 0) {
    this.t = start;
  }
  /** Advance past an observed timestamp. */
  observe(ts: number): void {
    if (ts > this.t) this.t = ts;
  }
  /** Tick and return the next value. */
  tick(): number {
    return ++this.t;
  }
  now(): number {
    return this.t;
  }
}
