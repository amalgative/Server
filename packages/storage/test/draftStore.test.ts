/**
 * Draft's durable half — `amalgative_draft` spec.md §18.
 *
 * ⚠⚠ **The property under test is that a CHECKPOINT DOES NOT TOUCH THIS.** Saving a
 * snapshot deletes the oplog up to the snapshot clock, because the oplog is a
 * catch-up buffer. Draft's deltas are the drawing's version history — the thing a
 * drafter comes back for on Thursday — so the same pruning would be silent, total
 * data loss of the feature's entire point. That is the same trap `sheet_history`
 * carries a warning about, and the same one that made Draft keep its `VersionLog`
 * out of its undo ring buffer.
 *
 * Both store implementations are held to it, because the tests run against memory
 * and production runs on SQLite.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, SqliteStore } from "@amalgative/storage";
import type { DraftCapableStore } from "../src/store.ts";
import { hasDraftStore } from "../src/store.ts";
import { DRAFT_TRUNK, type DraftLogEntry, type RoomSnapshot } from "@amalgative/protocol";

const ROOM = "doc:p1/dwg1";

const entry = (seq: number, branch = DRAFT_TRUNK): DraftLogEntry => ({
  seq,
  branch,
  clientId: "ada",
  delta: {
    label: "Move",
    time: 0,
    author: "ada",
    before: [{ id: `e${seq}`, type: "line" }],
    after: [{ id: `e${seq}`, type: "line", moved: true }],
  },
});

const snapshotAt = (clock: number): RoomSnapshot => ({
  room: ROOM,
  markups: {},
  layers: {},
  pages: {},
  clock,
});

function sqlite(): SqliteStore {
  return new SqliteStore(join(tmpdir(), `draft-${Math.random().toString(36).slice(2)}.db`));
}

/** Both implementations, run through the same assertions. */
const stores = (): [string, DraftCapableStore][] => [
  ["memory", new MemoryStore()],
  ["sqlite", sqlite()],
];

for (const [name, store] of stores()) {
  test(`${name}: ⚠⚠ a checkpoint prunes the OPLOG and leaves Draft's deltas alone`, async () => {
    await store.appendOps(ROOM, [], 0);
    await store.appendDraft(ROOM, [entry(1), entry(2), entry(3)]);

    // A checkpoint. This is the call that deletes `oplog` up to the clock.
    await store.saveSnapshot(ROOM, snapshotAt(999));

    const after = await store.loadDraft(ROOM);
    assert.equal(after.length, 3, "the version history survived the checkpoint");
    assert.deepEqual(after.map((e) => e.seq).sort((a, b) => a - b), [1, 2, 3]);
  });

  test(`${name}: an append is idempotent, so a replay does not duplicate history`, async () => {
    await store.appendDraft(ROOM, [entry(1)]);
    await store.appendDraft(ROOM, [entry(1)]);
    const all = await store.loadDraft(ROOM);
    // ⚠ A duplicated delta is a duplicated EDIT: a drafter comparing two versions
    // would be shown work that happened once as though it happened twice.
    assert.equal(all.filter((e) => e.seq === 1 && e.branch === DRAFT_TRUNK).length, 1);
  });

  test(`${name}: branches keep their own seq space`, async () => {
    // ⚠ Its own room: the stores above are shared across this loop, and asserting a
    // total row count in a shared room counts the previous tests' work. That is not
    // a hypothetical — it is how this test failed first time round.
    const room = `doc:p1/seqspace-${name}`;
    await store.appendDraft(room, [entry(1, DRAFT_TRUNK), entry(1, "wing")]);
    const all = await store.loadDraft(room);
    // Same seq, different branch — two rows, not a collision.
    assert.equal(all.length, 2);
    assert.deepEqual(all.map((e) => e.branch).sort(), [DRAFT_TRUNK, "wing"]);
  });

  test(`${name}: the tag counter round-trips, so a restart cannot re-mint a tag`, async () => {
    // ⚠ This was the ID counter until the lease was retired. The property is the
    // counter's, not that particular counter's: a value that did not survive a
    // restart would be re-handed, and `nextTag` re-handed means two drafters minting
    // ids under one author scope.
    await store.putDraftState(ROOM, { branches: [], tags: {}, nextTag: 501 });
    assert.equal((await store.loadDraftState(ROOM))?.nextTag, 501);
    // Overwritten in place rather than appended.
    await store.putDraftState(ROOM, { branches: [], tags: {}, nextTag: 900 });
    assert.equal((await store.loadDraftState(ROOM))?.nextTag, 900);
  });

  test(`${name}: a room with no Draft state reads as empty, not as an error`, async () => {
    assert.deepEqual(await store.loadDraft("doc:p1/never"), []);
    assert.equal(await store.loadDraftState("doc:p1/never"), null);
  });

  test(`${name}: the branch registry round-trips whole`, async () => {
    const branches = [
      { name: DRAFT_TRUNK, from: null, forkSeq: 0, createdAt: 0, author: "" },
      { name: "wing", from: DRAFT_TRUNK, forkSeq: 4, createdAt: 12, author: "ada" },
    ];
    await store.putDraftState(ROOM, { branches, tags: {}, nextTag: 0 });
    assert.deepEqual((await store.loadDraftState(ROOM))?.branches, branches);
  });

  test(`${name}: the tag map round-trips, so a drafter keeps their tag`, async () => {
    const room = `doc:p1/tags-${name}`;
    await store.putDraftState(room, {
      branches: [],
      tags: { "ada@co": "00", "sam@co": "01" },
      nextTag: 2,
    });
    const back = await store.loadDraftState(room);
    // ⚠ Without this a restart re-mints tags from zero and hands `00` to whoever
    // asks first — which may not be Ada, whose existing ids all begin `00-`.
    assert.deepEqual(back?.tags, { "ada@co": "00", "sam@co": "01" });
    assert.equal(back?.nextTag, 2);
  });
}

test("a store that hosts Draft announces itself, and a plain one does not", () => {
  assert.equal(hasDraftStore(new MemoryStore()), true);
  // ⚠ The vacuity guard: `hasDraftStore` must be capable of returning false, or
  // every caller's fallback path is dead code that has never run.
  const plain = {
    loadSnapshot: async () => null,
    saveSnapshot: async () => {},
    appendOps: async () => {},
    opsSince: async () => [],
    putBlob: async () => {},
    getBlob: async () => null,
    close: async () => {},
  };
  assert.equal(hasDraftStore(plain), false);
});
