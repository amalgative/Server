import { test } from "node:test";
import assert from "node:assert/strict";
import { beats, applyLww, Register, Lamport, type Cell } from "@amalgative/sync-core";

test("beats: higher ts wins", () => {
  assert.equal(beats({ ts: 2, author: "a" }, { ts: 1, author: "z" }), true);
  assert.equal(beats({ ts: 1, author: "z" }, { ts: 2, author: "a" }), false);
});

test("beats: equal ts breaks on author", () => {
  assert.equal(beats({ ts: 5, author: "b" }, { ts: 5, author: "a" }), true);
  assert.equal(beats({ ts: 5, author: "a" }, { ts: 5, author: "b" }), false);
  // identical stamp is NOT strictly newer (idempotent re-apply is a no-op)
  assert.equal(beats({ ts: 5, author: "a" }, { ts: 5, author: "a" }), false);
});

test("applyLww: newer accepted, older rejected", () => {
  const cells = new Map<string, Cell<string>>();
  assert.equal(applyLww(cells, "k", "v1", { ts: 1, author: "a" }), true);
  assert.equal(applyLww(cells, "k", "v0", { ts: 0, author: "z" }), false, "stale write loses");
  assert.equal(cells.get("k")?.value, "v1");
  assert.equal(applyLww(cells, "k", "v2", { ts: 2, author: "a" }), true);
  assert.equal(cells.get("k")?.value, "v2");
});

test("applyLww: tombstone (null) blocks a stale resurrection", () => {
  const cells = new Map<string, Cell<string>>();
  applyLww(cells, "k", "v", { ts: 5, author: "a" });
  assert.equal(applyLww(cells, "k", null, { ts: 6, author: "a" }), true, "delete wins");
  assert.equal(cells.get("k")?.value, null);
  // a put that was in flight with an older ts must NOT bring it back
  assert.equal(applyLww(cells, "k", "zombie", { ts: 4, author: "a" }), false);
  assert.equal(cells.get("k")?.value, null);
  // but a newer put does
  assert.equal(applyLww(cells, "k", "again", { ts: 7, author: "a" }), true);
  assert.equal(cells.get("k")?.value, "again");
});

test("Register: whole-value LWW", () => {
  const r = new Register<number[]>();
  assert.equal(r.set([1], { ts: 1, author: "a" }), true);
  assert.equal(r.set([2], { ts: 0, author: "z" }), false);
  assert.deepEqual(r.get(), [1]);
  assert.equal(r.set([3], { ts: 2, author: "a" }), true);
  assert.deepEqual(r.get(), [3]);
});

test("Lamport: observe advances, tick increments", () => {
  const c = new Lamport(3);
  c.observe(10);
  assert.equal(c.now(), 10);
  assert.equal(c.tick(), 11);
  c.observe(5); // stale observe is ignored
  assert.equal(c.now(), 11);
});
