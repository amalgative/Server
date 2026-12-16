/**
 * The Draft room — `amalgative_draft` spec.md §18, plan.md 7.2a/7.2c.
 *
 * ⚠⚠ **Most of what follows tests that the server does NOT do something.** Every
 * other room surface in this repo resolves writes; this one must not, because
 * `spec.md` §18.3's table says which concurrent edits merge and which must be shown
 * to a human, and the only place that table is evaluated is the client. A server
 * that helpfully resolved would be a second, disagreeing answer — and §18.6 names it:
 * *"'last write wins' on geometry is a drawing nobody can trust."*
 *
 * So: both sides of a divergence survive, nothing is pruned, and a push never fails
 * on a conflict.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG } from "../src/room.ts";
import { MAX_PULL } from "../src/draftLog.ts";
import {
  DRAFT_TAG_PATTERN,
  DRAFT_TRUNK,
  DraftSnapshotSchema,
  draftTagAt,
  type DraftDelta,
  type ServerMsg,
} from "@amalgative/protocol";

function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}

const presence = { name: "n", color: "#fff" };

/** A delta that moves one entity. Geometry is opaque here, exactly as on the wire. */
const delta = (id: string, x: number, label = "Move"): DraftDelta => ({
  label,
  time: 0,
  author: "ada",
  before: [{ id, type: "line", a: { x: 0, y: 0 } }],
  after: [{ id, type: "line", a: { x, y: 0 } }],
});

function room(now = () => 1000): Room {
  return new Room("doc:p1/dwg1", { ...DEFAULT_ROOM_CONFIG, now });
}

const draftLogs = (c: ReturnType<typeof conn>) =>
  c.sent.filter((m): m is Extract<ServerMsg, { t: "draftLog" }> => m.t === "draftLog");

/** The x an entry's single `after` entity ended at. Geometry is opaque on the wire. */
const endedAt = (e: { delta: { after: readonly unknown[] } }): number =>
  (e.delta.after[0] as unknown as { a: { x: number } }).a.x;

test("a push is APPENDED and numbered by the server", () => {
  const r = room();
  const entries = r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 5), delta("e2", 7)]);
  assert.ok(Array.isArray(entries));
  assert.deepEqual(entries.map((e) => e.seq), [1, 2]);
  assert.equal(r.draftHead(DRAFT_TRUNK), 2);
  // ⚠ The seq is the SERVER's. A client sends none and cannot influence one.
  assert.equal(entries[0]!.branch, DRAFT_TRUNK);
  assert.equal(entries[0]!.clientId, "c1");
});

test("a second push continues the numbering rather than restarting it", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 5)]);
  const second = r.applyDraftPush("c2", DRAFT_TRUNK, [delta("e2", 7)]);
  assert.deepEqual((second as { seq: number }[]).map((e) => e.seq), [2]);
});

test("⚠ TWO DRAFTERS EDITING ONE ENTITY: both deltas survive, neither wins", () => {
  // The heart of it. Under LWW one of these would overwrite the other by timestamp
  // — silently resolving exactly the case §18.3 marks CONFLICT. The room keeps both
  // and lets the client's merge engine ask a human.
  const r = room();
  r.applyDraftPush("ada", DRAFT_TRUNK, [delta("wall", 5)]);
  r.applyDraftPush("sam", DRAFT_TRUNK, [delta("wall", 9)]);
  const all = r.draftSince(DRAFT_TRUNK, 0)!;
  assert.equal(all.length, 2);
  assert.equal(endedAt(all[0]!), 5);
  assert.equal(endedAt(all[1]!), 9);
});

test("a push is fanned out to PEERS and echoed to the pusher with its seq", () => {
  const r = room();
  const a = conn("ada");
  const b = conn("sam");
  r.join(a, presence);
  r.join(b, presence);
  r.applyDraftPush("ada", DRAFT_TRUNK, [delta("e1", 5)]);
  // The peer hears it...
  assert.equal(draftLogs(b).length, 1);
  assert.equal(draftLogs(b)[0]!.entries[0]!.seq, 1);
  // ...and the pusher does NOT get the broadcast (the host echoes it separately, so
  // a double-send here would apply the delta twice on the client that made it).
  assert.equal(draftLogs(a).length, 0);
});

test("pulling from a position returns only what came after it", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1), delta("e2", 2), delta("e3", 3)]);
  assert.deepEqual(r.draftSince(DRAFT_TRUNK, 2)!.map((e) => e.seq), [3]);
  assert.deepEqual(r.draftSince(DRAFT_TRUNK, 0)!.map((e) => e.seq), [1, 2, 3]);
  // Caught up: nothing, rather than a repeat.
  assert.deepEqual(r.draftSince(DRAFT_TRUNK, 3)!, []);
});

test("a pull limit is CLAMPED, and head still reports the true end", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("a", 1), delta("b", 2), delta("c", 3)]);
  assert.equal(r.draftSince(DRAFT_TRUNK, 0, 2)!.length, 2);
  // ⚠ The client can tell a clamped page from a complete answer, so it knows to
  // ask again instead of believing it is caught up.
  assert.equal(r.draftHead(DRAFT_TRUNK), 3);
  assert.ok(MAX_PULL >= 1);
});

test("an unknown branch is REFUSED rather than silently created", () => {
  const r = room();
  assert.equal(r.applyDraftPush("c1", "nope", [delta("e1", 5)]), "unknown-branch");
  assert.equal(r.draftSince("nope", 0), null);
});

test("a branch is a name for a chain, and forks carry their fork point", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1), delta("e2", 2)]);
  const b = r.createDraftBranch("north-wing", DRAFT_TRUNK, 2, "ada");
  assert.deepEqual(b, {
    name: "north-wing",
    from: DRAFT_TRUNK,
    forkSeq: 2,
    createdAt: 1000,
    author: "ada",
  });
  // ⚠ A fresh branch has NO entries of its own — its shared history is the parent's
  // up to `forkSeq`, which the client walks. The server splices nothing.
  assert.deepEqual(r.draftSince("north-wing", 0)!, []);
  assert.equal(r.draftHead("north-wing"), 0);
});

test("branch refusals: a duplicate name, an unknown parent, a fork past the head", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1)]);
  assert.equal(r.createDraftBranch(DRAFT_TRUNK, DRAFT_TRUNK, 0, "ada"), "branch-exists");
  assert.equal(r.createDraftBranch("b", "ghost", 0, "ada"), "unknown-branch");
  // ⚠ Naming a delta that does not exist would give the branch shared history it
  // could never be handed, and the client's merge would see an empty ancestor.
  assert.equal(r.createDraftBranch("b", DRAFT_TRUNK, 2, "ada"), "bad-fork");
  assert.equal(r.createDraftBranch("b", DRAFT_TRUNK, 1, "ada") instanceof Object, true);
});

/**
 * ⚠⚠ **A branch cut from a BRANCH was refused with nothing wrong with its fork point,
 * and the client then lost that branch's work.** `forkSeq` mirrors Draft's `forkAt`,
 * which is a position in the parent's EFFECTIVE chain — the parent's inherited prefix
 * spliced onto its own deltas. This validated it against `head`, which counts only the
 * parent's OWN. The two agree on the trunk, because the trunk inherits nothing and
 * forks at 0, which is why it stood.
 *
 * Measured live: `wip` forked from `main` at 2 with 1 delta of its own, so a `wip2` cut
 * from it named `forkSeq` 3 against a `head("wip")` of 1 — `bad-fork`, and Draft's
 * `flush` marks work shared ON SEND, so `wip2`'s deltas left `unshared` and landed
 * nowhere. The same silent loss as a branch cut offline, one level down.
 */
test("⚠⚠ a fork point is a position in the parent's EFFECTIVE chain, not its own", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1), delta("e2", 2)]);
  assert.equal(r.createDraftBranch("wip", DRAFT_TRUNK, 2, "ada") instanceof Object, true);
  r.applyDraftPush("c1", "wip", [delta("e3", 3)]);
  // `wip` owns 1 delta and inherits 2, so its history is 3 long and a child may fork
  // anywhere up to there. Against `head("wip")` — which is 1 — this was `bad-fork`.
  assert.equal(r.createDraftBranch("wip2", "wip", 3, "ada") instanceof Object, true);
  // ⚠ And the limit still bites one past the end: the check is loosened, not removed.
  assert.equal(r.createDraftBranch("wip3", "wip", 4, "ada"), "bad-fork");
  // ⚠ Three deep, because `effectiveLength` recurses and a chain of branches is legal.
  r.applyDraftPush("c1", "wip2", [delta("e4", 4)]);
  assert.equal(r.createDraftBranch("wip4", "wip2", 4, "ada") instanceof Object, true);
  assert.equal(r.createDraftBranch("wip5", "wip2", 5, "ada"), "bad-fork");
});

test("two branches accumulate independently", () => {
  const r = room();
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1)]);
  r.createDraftBranch("wing", DRAFT_TRUNK, 1, "ada");
  r.applyDraftPush("c2", "wing", [delta("e2", 2), delta("e3", 3)]);
  assert.deepEqual(r.draftSince("wing", 0)!.map((e) => e.seq), [1, 2]);
  // The trunk is untouched by the branch's work.
  assert.deepEqual(r.draftSince(DRAFT_TRUNK, 0)!.map((e) => e.seq), [1]);
});

test("creating a branch tells EVERYONE, including its creator", () => {
  const r = room();
  const a = conn("ada");
  r.join(a, presence);
  r.createDraftBranch("wing", DRAFT_TRUNK, 0, "ada");
  const frames = a.sent.filter((m) => m.t === "draftBranches");
  assert.equal(frames.length, 1);
  assert.deepEqual(
    (frames[0] as Extract<ServerMsg, { t: "draftBranches" }>).branches.map((b) => b.name).sort(),
    [DRAFT_TRUNK, "wing"],
  );
});

// ── §18.2: the author TAG, which is what actually prevents a collision ──────

test("two identities get DIFFERENT tags; one identity always gets the SAME tag", () => {
  const r = room();
  const ada = r.grantDraftIdentity("ada@co");
  const sam = r.grantDraftIdentity("sam@co");
  assert.notEqual(ada.tag, sam.tag);
  // ⚠ Stable: a drafter rejoining tomorrow must keep the tag yesterday's ids were
  // minted under, or "who minted this handle" — §18.2's whole question — is lost.
  assert.equal(r.grantDraftIdentity("ada@co").tag, ada.tag);
});

test("⚠⚠ every tag the server mints is one DRAFT will accept", () => {
  // The cross-repo constraint, and the only place it can be checked from this
  // side. Draft's `isAuthorTag` is /^[a-z0-9]{2,8}$/ and it THROWS on anything
  // else — a tag with a `-` would make Draft parse half of itself as the sequence.
  // A server that minted one would break the client at the moment it joined.
  const r = room();
  for (let i = 0; i < 200; i++) {
    assert.match(r.grantDraftIdentity(`user${i}@co`).tag, DRAFT_TAG_PATTERN);
  }
  // And far past the two-character rollover, where the format changes shape.
  for (const n of [0, 1, 35, 36, 1295, 1296, 46655, 46656, 1_000_000]) {
    assert.match(draftTagAt(n), DRAFT_TAG_PATTERN);
  }
});

test("⚠⚠ a snapshot persisted with the retired `nextId` still parses", () => {
  // THE STORAGE HALF of retiring the id lease, and the mirror of the wire half: every
  // room persisted before this carries `nextId` in its `draft_state` row. A schema
  // that refused the retired key would fail to hydrate every one of them — losing
  // their branches and, worse, their TAG MAP, which is the thing that stops two
  // drafters minting one id scope. A plain `z.object` strips it instead.
  const parsed = DraftSnapshotSchema.parse({
    branches: [],
    nextId: 500,
    tags: { "ada@co": "00" },
    nextTag: 1,
  });
  assert.deepEqual(parsed.tags, { "ada@co": "00" });
  assert.equal(parsed.nextTag, 1);
  assert.equal("nextId" in parsed, false, "the retired key is dropped, not carried");
});

test("a tag is granted whole, and two identities never share one", () => {
  const r = room();
  const first = r.grantDraftIdentity("ada@co");
  const second = r.grantDraftIdentity("sam@co");
  assert.match(first.tag, DRAFT_TAG_PATTERN);
  assert.notEqual(first.tag, second.tag);
});

test("tags survive a restart, and a stale snapshot cannot re-hand one", () => {
  const first = room();
  const ada = first.grantDraftIdentity("ada@co");
  const stale = room().draftState();

  const restarted = room();
  restarted.hydrateDraft(first.draftState(), []);
  assert.equal(restarted.grantDraftIdentity("ada@co").tag, ada.tag, "Ada keeps her tag");
  // A newcomer gets a fresh one rather than Ada's.
  assert.notEqual(restarted.grantDraftIdentity("new@co").tag, ada.tag);

  // ⚠ Forward only: hydrating an EMPTY state over a live room must not reset the
  // counter and hand Ada's tag to the next person who asks.
  restarted.hydrateDraft(stale, []);
  assert.notEqual(restarted.grantDraftIdentity("later@co").tag, ada.tag);
});

test("hydration does not overwrite a tag a LIVE client is already minting under", () => {
  // ⚠ The one case where the store is NOT authoritative. Ada is connected and her
  // ids all begin `00-`; a snapshot that maps her to `01` — stale, or restored from
  // elsewhere — must not silently change what her next id looks like. Whatever the
  // store says, the tag already handed out is the one in the drawing.
  const r = room();
  const live = r.grantDraftIdentity("ada@co").tag;
  r.hydrateDraft(
    { branches: [], tags: { "ada@co": "zz" }, nextTag: 9 },
    [],
  );
  assert.equal(r.grantDraftIdentity("ada@co").tag, live);
});

test("a tag grant is persisted before it is returned", () => {
  const states: { nextTag: number }[] = [];
  const r = new Room("doc:p1/dwg1", DEFAULT_ROOM_CONFIG, {
    onDraftState: (_id, s) => void states.push(s),
  });
  r.grantDraftIdentity("ada@co");
  assert.equal(states.length, 1);
  assert.equal(states[0]!.nextTag, 1);
});

// ── Durability ──────────────────────────────────────────────────────────────

test("accepted deltas are handed to the durable hook AS THEY HAPPEN", () => {
  const appended: number[] = [];
  const r = new Room("doc:p1/dwg1", DEFAULT_ROOM_CONFIG, {
    onDraftDeltas: (_id, entries) => void appended.push(...entries.map((e) => e.seq)),
  });
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1), delta("e2", 2)]);
  // ⚠ Not at eviction, and not via the snapshot — both would truncate the drawing's
  // version history, which is the defect this whole design avoids.
  assert.deepEqual(appended, [1, 2]);
});

test("a rehydrated room serves the deltas it was restarted with", () => {
  const first = room();
  first.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1), delta("e2", 2)]);
  const entries = first.draftSince(DRAFT_TRUNK, 0)!;

  const restarted = room();
  restarted.hydrateDraft(first.draftState(), entries);
  assert.deepEqual(restarted.draftSince(DRAFT_TRUNK, 0)!.map((e) => e.seq), [1, 2]);
  // ⚠ And numbering continues rather than colliding with what was restored.
  assert.deepEqual(
    (restarted.applyDraftPush("c1", DRAFT_TRUNK, [delta("e3", 3)]) as { seq: number }[]).map(
      (e) => e.seq,
    ),
    [3],
  );
});

test("durable rows in any order are restored in SEQ order", () => {
  const first = room();
  first.applyDraftPush("c1", DRAFT_TRUNK, [delta("a", 1), delta("b", 2), delta("c", 3)]);
  const shuffled = [...first.draftSince(DRAFT_TRUNK, 0)!].reverse();
  const restarted = room();
  restarted.hydrateDraft(first.draftState(), shuffled);
  // ⚠ A store returns rows in whatever order it likes; a version history read
  // backwards is a drawing rebuilt wrong.
  assert.deepEqual(restarted.draftSince(DRAFT_TRUNK, 0)!.map((e) => e.seq), [1, 2, 3]);
});

// ── The additive rule ───────────────────────────────────────────────────────

test("⚠ a room that has never hosted a drawing is NOT a Draft room", () => {
  // Every room in this repo constructs a DraftLog, including the editor's and
  // Manage's. If this read true by default, every one of their snapshots and every
  // joiner would gain Draft state they never had.
  assert.equal(room().draftInUse, false);
  const withDelta = room();
  withDelta.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1)]);
  assert.equal(withDelta.draftInUse, true);
  const withBranch = room();
  withBranch.createDraftBranch("wing", DRAFT_TRUNK, 0, "ada");
  assert.equal(withBranch.draftInUse, true);
  // ⚠ A LEASE was a fourth case here and is gone with `leaseDraftIds`. It cost no
  // coverage: a lease was only ever granted alongside a tag, in `grantDraftIdentity`,
  // so the case below is the same room reached by the only route that existed.
  const withTag = room();
  withTag.grantDraftIdentity("ada@co");
  assert.equal(withTag.draftInUse, true);
});

test("a Draft push leaves the room's markup snapshot and clock untouched", () => {
  const r = room();
  const before = JSON.stringify(r.snapshot());
  r.applyDraftPush("c1", DRAFT_TRUNK, [delta("e1", 1)]);
  // ⚠ The room clock orders LWW ops and drives markup reconnect. Sharing it with a
  // per-branch seq would make a markup op appear to advance a drawing's history.
  assert.equal(JSON.stringify(r.snapshot()), before);
});

// ── §18.5: the offline case, which is what proves the design ────────────────

test("⚠⚠ OFFLINE: a queued chain pushes and merges on reconnect, with no special path", () => {
  const r = room();
  const online = conn("sam");
  r.join(online, presence);

  // Ada is on a train. Sam keeps working.
  r.applyDraftPush("sam", DRAFT_TRUNK, [delta("core", 1), delta("core", 2)]);
  const adaLastSeen = 0;

  // Ada reconnects and pushes the whole queue at once. It cannot be rejected.
  const pushed = r.applyDraftPush("ada", DRAFT_TRUNK, [
    delta("north", 10),
    delta("north", 11),
    delta("north", 12),
  ]);
  assert.ok(Array.isArray(pushed), "a queued offline batch is never refused");
  assert.deepEqual(pushed.map((e) => e.seq), [3, 4, 5]);

  // And Ada pulls what she missed — the same frame a live delta arrives in.
  const missed = r.draftSince(DRAFT_TRUNK, adaLastSeen)!;
  assert.deepEqual(missed.map((e) => e.clientId), ["sam", "sam", "ada", "ada", "ada"]);

  // ⚠ Everything both drafters did is present, in one order, with nothing resolved.
  // The merge — and the decision about `core` vs `north` — happens on Ada's machine.
  assert.equal(r.draftHead(DRAFT_TRUNK), 5);
});
