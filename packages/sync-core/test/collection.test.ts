import { test } from "node:test";
import assert from "node:assert/strict";
import { LwwCollection } from "../src/collection.ts";

const stamp = (ts: number, author = "A") => ({ ts, author });

test("last writer wins, and a loser changes nothing", () => {
  const c = new LwwCollection<string>();
  assert.equal(c.put("doc", "e1", "first", stamp(1)), true);
  assert.equal(c.put("doc", "e1", "stale", stamp(0)), false, "an older stamp must lose");
  assert.deepEqual(c.live("doc"), ["first"]);
});

test("a tombstone hides the value and a stale put cannot resurrect it", () => {
  const c = new LwwCollection<string>();
  c.put("doc", "e1", "v", stamp(1));
  c.delete("doc", "e1", stamp(5), 1_000);
  assert.deepEqual(c.live("doc"), [], "deleted");
  assert.equal(c.put("doc", "e1", "late", stamp(3)), false, "an in-flight older put must lose");
  assert.deepEqual(c.live("doc"), []);
});

test("⚠ a winning put clears the tombstone, so the value is not swept later", () => {
  // The branch the room's own tests never reached, and the one that would
  // delete LIVE data on a timer if it were wrong: delete, then a newer put
  // brings the value back, then the sweep runs long after the grace window.
  const c = new LwwCollection<string>();
  c.put("doc", "e1", "v", stamp(1));
  c.delete("doc", "e1", stamp(2), 1_000);
  assert.equal(c.tombstoneCount, 1);
  assert.equal(c.put("doc", "e1", "back", stamp(3)), true);
  assert.equal(c.tombstoneCount, 0, "the tombstone must go with the resurrection");

  assert.equal(c.sweep(9_999_999), 0, "nothing to sweep");
  assert.deepEqual(c.live("doc"), ["back"], "⚠ the live value survived the sweep");
});

test("sweep drops tombstones at or before the cutoff, and keeps newer ones", () => {
  const c = new LwwCollection<string>();
  c.put("doc", "old", "a", stamp(1));
  c.put("doc", "new", "b", stamp(1));
  c.delete("doc", "old", stamp(2), 1_000);
  c.delete("doc", "new", stamp(2), 5_000);

  assert.equal(c.sweep(1_000), 1, "only the one past the cutoff");
  assert.equal(c.tombstoneCount, 1);
  assert.equal(c.sweep(5_000), 1);
  assert.equal(c.tombstoneCount, 0);
});

test("⚠ ids in different scopes cannot collide", () => {
  // The reason the old code built a `docId + separator + id` key at all — and
  // the reason it needed a separator no id could contain, which is how five
  // literal NUL bytes ended up in `room.ts`. A nested map has no separator to
  // collide with, so this is structural rather than a matter of picking a rare
  // character.
  const c = new LwwCollection<string>();
  c.put("doc:a", "e1", "A's", stamp(1));
  c.put("doc:b", "e1", "B's", stamp(1));
  assert.deepEqual(c.live("doc:a"), ["A's"]);
  assert.deepEqual(c.live("doc:b"), ["B's"]);

  c.delete("doc:a", "e1", stamp(2), 1_000);
  assert.deepEqual(c.live("doc:a"), [], "deleting in one scope…");
  assert.deepEqual(c.live("doc:b"), ["B's"], "…must not touch the other");

  c.sweep(9_999);
  assert.deepEqual(c.live("doc:b"), ["B's"], "and neither must the sweep");
});

test("a scope nobody has written to is empty, not undefined", () => {
  const c = new LwwCollection<string>();
  assert.deepEqual(c.live("never"), []);
  assert.deepEqual(c.liveByScope(), {});
});

test("liveByScope reports every scope, tombstones excluded", () => {
  const c = new LwwCollection<string>();
  c.put("d1", "a", "one", stamp(1));
  c.put("d2", "b", "two", stamp(1));
  c.delete("d2", "b", stamp(2), 1);
  assert.deepEqual(c.liveByScope(), { d1: ["one"], d2: [] });
});

test("hydrate seeds a scope without racing", () => {
  // Rehydration is not a write: there is nothing to lose an LWW race against,
  // and a persisted snapshot is by definition what the room already agreed.
  const c = new LwwCollection<string>();
  c.hydrate("doc", [["e1", { value: "persisted", stamp: stamp(7) }]]);
  assert.deepEqual(c.live("doc"), ["persisted"]);
  assert.equal(c.put("doc", "e1", "older", stamp(3)), false, "and it still beats older writes");
});

test("⚠ get() returns a live value, and a TOMBSTONE reads as absent", () => {
  // ⚠ `Cell.value === null` IS the tombstone, so returning it would hand a caller a
  // deleted entity dressed as a live one holding nothing — and those mean different
  // things everywhere this collection is used.
  //
  // ⚠ Tested HERE rather than through §13.4's history, which added `get`: a cell is
  // never deleted on the wire (clearing one is an edit), so the history path cannot
  // reach the tombstone branch at all. A mutation removing the guard left every
  // history test green, which is how this gap was found.
  const c = new LwwCollection<string>();
  c.put("s", "a", "alive", { ts: 1, author: "A" });
  assert.equal(c.get("s", "a"), "alive");
  assert.equal(c.get("s", "missing"), undefined);
  assert.equal(c.get("other", "a"), undefined);

  c.delete("s", "a", { ts: 2, author: "A" }, 1000);
  assert.equal(c.get("s", "a"), undefined, "a tombstoned entity read as live");

  // ⚠ And a winning put brings it back — the tombstone must not outlive the value.
  c.put("s", "a", "again", { ts: 3, author: "A" });
  assert.equal(c.get("s", "a"), "again");
});
