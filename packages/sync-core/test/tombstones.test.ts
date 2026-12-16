/**
 * ⚠⚠ A deletion must outlive a restart, and a Huddle room must never forget one —
 * `docs/HUDDLE.md` §C3, a 0.7.3 correctness item.
 *
 * The failure: a tombstone is what stops a late `put` (a queued edit from a client that
 * was offline) from bringing back a markup somebody else deleted. Tombstones were swept
 * after five minutes AND were never persisted — the snapshot carried only live markups —
 * so a six-minute Wi-Fi drop, or any restart at all, let the deleted markup come back.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Markup, MarkupOp, Presence, RoomSnapshot, ServerMsg } from "@amalgative/protocol";
import { DEFAULT_MANAGER_CONFIG, Room, RoomManager, type Connection, type RoomPersistence } from "@amalgative/sync-core";

/** In-memory persistence — sync-core depends on protocol alone, so no storage package. */
function memoryPersistence(): RoomPersistence {
  const snaps = new Map<string, RoomSnapshot>();
  return { loadSnapshot: async (id) => snaps.get(id) ?? null, saveSnapshot: async (id, s) => void snaps.set(id, s) };
}

class FakeConn implements Connection {
  readonly sent: ServerMsg[] = [];
  readonly id: string;
  constructor(id: string) { this.id = id; }
  send(msg: ServerMsg): void { this.sent.push(msg); }
  close(): void {}
}
const PRES: Presence = { name: "T", color: "#f00" };
const markup = (id: string, author: string): Markup => ({
  id, type: "rectangle", page: 0, layerId: null, strokeColor: "#000", strokeWidth: 1, strokeOpacity: 1, fillColor: null,
  fillOpacity: 1, lineStyle: "solid", author, createdAt: 1, subject: "Rect", x: 0, y: 0, width: 10, height: 10,
}) as Markup;
const put = (id: string, author: string, ts: number): MarkupOp => ({ kind: "put", docId: "d1", markup: markup(id, author), ts, author });
const del = (id: string, author: string, ts: number): MarkupOp => ({ kind: "delete", docId: "d1", id, ts, author });
const liveIds = (r: Room) => (r.snapshot().markups["d1"] ?? []).map((m) => m.id);

test("⚠⚠⚠ a deletion survives a RESTART: a late put for a deleted markup does not bring it back", () => {
  let clock = 10_000;
  const cfg = { maxMembers: 0, oplogLimit: 100, tombstoneGraceMs: 60_000, now: () => clock };
  const before = new Room("doc:p/d1", cfg);
  before.join(new FakeConn("A"), PRES);
  before.applyOps("A", [put("m1", "A", 5), put("m2", "A", 6)]);
  before.applyOps("A", [del("m1", "B", 20)]);
  const saved = before.persistedSnapshot();
  assert.ok(saved.markupTombstones?.["d1"]?.some((t) => t.id === "m1"), "the persisted snapshot does not carry the deletion");
  assert.equal(before.snapshot().markupTombstones, undefined, "⚠ a joiner's snapshot carries tombstones — it has no use for them");

  const after = new Room("doc:p/d1", cfg);
  after.hydrate(saved);
  after.join(new FakeConn("A"), PRES);
  /* The offline client's queued edit: stamped BEFORE the delete. */
  after.applyOps("A", [put("m1", "A", 7)]);
  assert.deepEqual(liveIds(after), ["m2"], "⚠⚠⚠ a restart forgot a deletion, and a late put resurrected the markup");
  /* A put stamped AFTER the delete still wins — the tombstone is a stamp, not a ban. */
  after.applyOps("A", [put("m1", "A", 21)]);
  assert.deepEqual(liveIds(after).sort(), ["m1", "m2"]);

  /* And a restored tombstone still sweeps on its ORIGINAL time, not the reload's. */
  const again = new Room("doc:p/d1", cfg);
  again.hydrate(saved);
  clock += 60_001;
  assert.equal(again.sweep(), 1, "a restored tombstone never sweeps — or sweeps on the reload's clock");
});

test("⚠⚠⚠ a Huddle room NEVER sweeps a tombstone — a long offline gap cannot resurrect", async () => {
  let clock = 10_000;
  const m = new RoomManager(memoryPersistence(), {
    ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0, now: () => clock,
    graceFor: (id) => (id.startsWith("doc:h-") ? Infinity : DEFAULT_MANAGER_CONFIG.tombstoneGraceMs),
  });
  const huddle = await m.get("doc:h-abcdefghijklmnop/d1");
  const plain = await m.get("doc:p/d1");
  for (const r of [huddle, plain]) {
    r.join(new FakeConn("A"), PRES);
    r.applyOps("A", [put("m1", "A", 5)]);
    r.applyOps("A", [del("m1", "B", 20)]);
  }
  clock += 365 * 86_400_000;
  assert.equal(huddle.sweep(), 0, "⚠⚠⚠ a Huddle room swept a tombstone — an offline client can now resurrect the markup");
  assert.equal(plain.sweep(), 1, "the control — an ordinary room still sweeps");
  huddle.applyOps("A", [put("m1", "A", 7)]);
  assert.deepEqual(liveIds(huddle), [], "⚠⚠⚠ a year-late put resurrected a deleted markup in a Huddle");
  await m.shutdown();
});
