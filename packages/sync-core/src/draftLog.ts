/**
 * Draft's ordered, append-only delta chains — `amalgative_draft` spec.md §18,
 * plan.md 7.2a/7.2c.
 *
 * ⚠⚠ **NOT an `LwwCollection`, and the difference is the point.** Every other room
 * state in this repo is "entities keyed by id, resolved last-writer-wins": the
 * editor's markups, Manage's rows and cells, §13.1's comments. Draft is a CHAIN —
 * ordered, append-only, and never resolved by anybody here. Reusing the LWW
 * collection would have silently answered §18.3's conflict questions by timestamp,
 * which is exactly what `spec.md` §18.6 lists under "what this is NOT": *"Automatic
 * conflict resolution — 'last write wins' on geometry is a drawing nobody can
 * trust."*
 *
 * ⚠ **So this class has no `put`, no tombstone and no sweep.** It appends, it orders,
 * and it answers "what happened after position N". That is the whole surface, and it
 * is small on purpose: everything a drafter would call *merging* happens on the
 * client, where a human can look at the geometry.
 *
 * ⚠ **Nothing here is ever pruned.** A delta chain IS the drawing's version history,
 * so the truncation that is right for a catch-up buffer is fatal here — the same
 * argument `sheet_history` already carries, and the same one that made Draft keep its
 * `VersionLog` out of its undo ring buffer.
 */

import {
  draftTagAt,
  DRAFT_TRUNK,
  type DraftBranch,
  type DraftDelta,
  type DraftLogEntry,
  type DraftSnapshot,
} from "@amalgative/protocol";

/** Most entries one `draftPull` may return. A client's `limit` is clamped to this. */
export const MAX_PULL = 500;
/** Ordinals per lease when a client does not ask, and the ceiling when it does. */

/** Why a Draft request was not served. Discriminators, not prose — the client words it. */
export type DraftRefusal = "unknown-branch" | "branch-exists" | "bad-fork";

export class DraftLog {
  /** branch name → its own entries, in server order. */
  private readonly chains = new Map<string, DraftLogEntry[]>();
  private readonly branchRecords = new Map<string, DraftBranch>();
  /** identity → assigned tag, and the counter that mints the next one. */
  private readonly tags = new Map<string, string>();
  private nextTag = 0;

  constructor() {
    this.chains.set(DRAFT_TRUNK, []);
    this.branchRecords.set(DRAFT_TRUNK, {
      name: DRAFT_TRUNK,
      from: null,
      forkSeq: 0,
      createdAt: 0,
      author: "",
    });
  }

  /** Does this branch exist? */
  has(branch: string): boolean {
    return this.chains.has(branch);
  }

  /**
   * Has this room ever been used as a Draft room?
   *
   * ⚠ **A fresh `DraftLog` must read as UNUSED**, because every room in this repo
   * constructs one — the editor's doc rooms and Manage's sheet rooms included. If
   * this were true by default, every one of their snapshots would gain a `draft` key
   * they never had, which is the additive rule the `sheet` field is written under
   * broken from the inside. The trunk existing is not use; a delta, a branch or a
   * granted TAG is.
   *
   * ⚠ **`nextId > 1` was the first test here and is gone with the lease.** It is not
   * a lost condition: a lease was only ever granted by `grantDraftIdentity`, in the
   * same call that assigns a tag, so `tags.size` covers every room the deleted line
   * covered. Checked rather than assumed — `leaseDraftIds` had no caller outside its
   * own tests.
   */
  get inUse(): boolean {
    if (this.tags.size) return true;
    if (this.branchRecords.size > 1) return true;
    for (const chain of this.chains.values()) if (chain.length) return true;
    return false;
  }

  branches(): DraftBranch[] {
    return [...this.branchRecords.values()];
  }

  /** The last `seq` on a branch's own chain. 0 when it has none of its own yet. */
  head(branch: string): number {
    const chain = this.chains.get(branch);
    const last = chain?.[chain.length - 1];
    return last ? last.seq : 0;
  }

  /**
   * How long a branch's history is INCLUDING everything it inherits.
   *
   * ⚠⚠ **`forkSeq` is a position in the parent's EFFECTIVE chain, and `head` is a
   * position in its OWN.** Draft's `BranchRecord.forkAt` — which this field mirrors
   * deliberately, so the two ends of §18.5 describe a branch identically — is measured
   * against `effective()`, the parent's inherited prefix spliced onto its own deltas.
   * Validating it against `head` compares two different measurements that happen to
   * agree on the trunk, because the trunk inherits nothing and forks at 0.
   *
   * **Measured live**: a branch cut from a BRANCH was refused `bad-fork` with every
   * delta already pushed and nothing wrong with the fork point. `wip` forked from
   * `main` at 2 and had 1 delta of its own, so a `wip2` cut from it named `forkSeq` 3
   * — against `head("wip")`, which is 1. The client then had that branch's work marked
   * shared on send and it landed nowhere: the same silent loss as a branch cut
   * offline, one level down.
   *
   * ⚠ **Recursive, because a branch may fork from a branch that forked from a branch.**
   * The chain terminates at the trunk, whose `from` is null and whose `forkSeq` is 0 —
   * and `createBranch` only ever names a parent that already exists, so there is no
   * cycle to guard against.
   */
  private effectiveLength(branch: string): number {
    const rec = this.branchRecords.get(branch);
    if (!rec || rec.from === null) return this.head(branch);
    return rec.forkSeq + this.head(branch);
  }

  /**
   * Append deltas to a branch, numbering them.
   *
   * ⚠ **This cannot fail on a conflict, and there is no code path where it could.**
   * §18.4 requires that a push which diverges comes back to the drafter as a MERGE
   * they resolve in the drawing, never as a rejection — so the server appends both
   * chains and lets the client discover the divergence when it pulls. An unknown
   * branch is refused, but that is a bad request, not a conflict.
   */
  append(branch: string, deltas: readonly DraftDelta[], clientId: string): DraftLogEntry[] {
    const chain = this.chains.get(branch);
    if (!chain) return [];
    const out: DraftLogEntry[] = [];
    let seq = this.head(branch);
    for (const delta of deltas) {
      const entry: DraftLogEntry = { seq: ++seq, branch, delta, clientId };
      chain.push(entry);
      out.push(entry);
    }
    return out;
  }

  /**
   * A branch's own entries after `since`, clamped.
   *
   * ⚠⚠ **A branch's OWN entries — its parent's are not spliced in, deliberately.** A
   * merge asks for *"the other branch's deltas from the point they diverged"*
   * (§18.3), which is precisely this. A client that also wants the shared history
   * walks `from`/`forkSeq` itself and pulls the parent with a `limit` — which keeps
   * `seq` meaning one unambiguous thing (a position on one chain) instead of a
   * position in an assembled view that changes shape as branches are added.
   *
   * ⚠ **`limit` is clamped rather than honoured.** A client naming its own page size
   * is a client naming how much memory the server spends on it.
   */
  since(branch: string, since: number, limit?: number): DraftLogEntry[] {
    const chain = this.chains.get(branch);
    if (!chain) return [];
    const n = Math.min(limit && limit > 0 ? limit : MAX_PULL, MAX_PULL);
    const out: DraftLogEntry[] = [];
    for (const e of chain) {
      if (e.seq <= since) continue;
      out.push(e);
      if (out.length >= n) break;
    }
    return out;
  }

  /**
   * Fork a new chain from a named point (`plan.md` 7.2a — a branch is a name for a
   * chain).
   *
   * ⚠ **A fork point beyond the parent's history is refused.** It names a delta that
   * does not exist, so the branch would claim shared history it could never be given
   * — and the client's merge would silently see an empty common ancestor.
   *
   * ⚠⚠ **Against the parent's EFFECTIVE length, not its `head`** — see
   * `effectiveLength`. Comparing against `head` refused every branch cut from a branch,
   * because the client measures `forkSeq` in the parent's inherited chain and `head`
   * counts only the parent's own. Identical on the trunk, which is why it stood.
   */
  createBranch(
    name: string,
    from: string,
    forkSeq: number,
    author: string,
    now: number,
  ): DraftBranch | DraftRefusal {
    if (this.chains.has(name)) return "branch-exists";
    if (!this.chains.has(from)) return "unknown-branch";
    if (forkSeq > this.effectiveLength(from)) return "bad-fork";
    const record: DraftBranch = { name, from, forkSeq, createdAt: now, author };
    this.chains.set(name, []);
    this.branchRecords.set(name, record);
    return record;
  }

  /**
   * The author tag for one identity, minting it on first ask (§18.2, §18.5).
   *
   * ⚠ **Stable per identity, and that is the point** — the same drafter rejoining
   * gets the same tag, so "who minted this handle" stays answerable. Two identities
   * can never share one, because the counter only moves forward.
   */
  assignTag(identity: string): string {
    const existing = this.tags.get(identity);
    if (existing) return existing;
    const tag = draftTagAt(this.nextTag++);
    this.tags.set(identity, tag);
    return tag;
  }

  /** What the room persists: branches, counters and tag assignments. Never deltas. */
  snapshot(): DraftSnapshot {
    return {
      branches: this.branches(),
      tags: Object.fromEntries(this.tags),
      nextTag: this.nextTag,
    };
  }

  /**
   * Restore from a persisted snapshot plus the durable entries.
   *
   * ⚠ **`nextTag` only ever moves FORWARD.** A snapshot older than a tag already
   * granted would otherwise wind the counter back and mint that tag for a second
   * drafter. `nextId` carried the same rule for id leases and is deleted with them;
   * ⚠ **an old snapshot still CARRYING `nextId` parses fine** — `DraftSnapshotSchema`
   * is a plain `z.object`, so the retired key is stripped rather than refused, and
   * every room persisted before this goes on hydrating.
   */
  hydrate(snap: DraftSnapshot | undefined, entries: readonly DraftLogEntry[]): void {
    if (snap) {
      for (const b of snap.branches) {
        if (!this.chains.has(b.name)) this.chains.set(b.name, []);
        this.branchRecords.set(b.name, b);
      }
      for (const [identity, tag] of Object.entries(snap.tags ?? {})) {
        if (!this.tags.has(identity)) this.tags.set(identity, tag);
      }
      // ⚠ Forward only, for the reason above: a stale snapshot
      // must not let a tag already given to one drafter be handed to another.
      this.nextTag = Math.max(this.nextTag, snap.nextTag ?? 0);
    }
    for (const e of entries) {
      let chain = this.chains.get(e.branch);
      if (!chain) {
        chain = [];
        this.chains.set(e.branch, chain);
      }
      chain.push(e);
    }
    // Durable rows arrive in whatever order a store returns them.
    for (const chain of this.chains.values()) chain.sort((a, b) => a.seq - b.seq);
  }
}
