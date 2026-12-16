import { test } from "node:test";
import assert from "node:assert/strict";
import type { Markup, MarkupOp, Presence, ServerMsg } from "@amalgative/protocol";
import { Room, RoomFullError, type Connection } from "@amalgative/sync-core";

// ── test helpers ──────────────────────────────────────────────────────────

class FakeConn implements Connection {
  readonly id: string;
  readonly sent: ServerMsg[] = [];
  closed = false;
  constructor(id: string) {
    this.id = id;
  }
  send(msg: ServerMsg): void {
    this.sent.push(msg);
  }
  close(): void {
    this.closed = true;
  }
  /** All op-broadcast frames received. */
  ops(): Extract<ServerMsg, { t: "op" }>[] {
    return this.sent.filter((m): m is Extract<ServerMsg, { t: "op" }> => m.t === "op");
  }
}

const PRES: Presence = { name: "Tester", color: "#f00" };

function markup(id: string, author: string, x = 0): Markup {
  return {
    id,
    type: "rectangle",
    page: 0,
    layerId: null,
    strokeColor: "#000",
    strokeWidth: 1,
    strokeOpacity: 1,
    fillColor: null,
    fillOpacity: 1,
    lineStyle: "solid",
    author,
    createdAt: 1,
    subject: "Rect",
    x,
    y: 0,
    width: 10,
    height: 10,
  } as Markup;
}

const put = (id: string, author: string, ts: number, x = 0): MarkupOp => ({
  kind: "put",
  docId: "d1",
  markup: markup(id, author, x),
  ts,
  author,
});
const del = (id: string, author: string, ts: number): MarkupOp => ({
  kind: "delete",
  docId: "d1",
  id,
  ts,
  author,
});

// ── tests ─────────────────────────────────────────────────────────────────

test("join returns a welcome snapshot for a fresh client", () => {
  const room = new Room("doc:p/d1");
  const a = new FakeConn("A");
  const res = room.join(a, PRES);
  assert.equal(res.kind, "welcome");
  if (res.kind !== "welcome") return;
  assert.equal(res.clock, 0);
  assert.equal(res.members.length, 1);
});

test("ops fan out to peers but not the sender", () => {
  const room = new Room("doc:p/d1");
  const a = new FakeConn("A");
  const b = new FakeConn("B");
  room.join(a, PRES);
  room.join(b, PRES);
  const accepted = room.applyOps("A", [put("m1", "A", 1)]);
  assert.equal(accepted.length, 1);
  assert.equal(a.ops().length, 0, "sender does not get its own op echoed");
  assert.equal(b.ops().length, 1, "peer receives the op");
  assert.equal(b.ops()[0]?.from, "A");
  assert.equal(b.ops()[0]?.clock, 1);
});

test("LWW: highest ts wins on a concurrent put to the same id", () => {
  const room = new Room("doc:p/d1");
  room.join(new FakeConn("A"), PRES);
  room.applyOps("A", [put("m1", "A", 1, 100)]);
  room.applyOps("B", [put("m1", "B", 2, 200)]); // newer
  room.applyOps("C", [put("m1", "C", 1, 300)]); // stale — loses
  const snap = room.snapshot();
  const m = snap.markups["d1"]?.find((x) => x.id === "m1");
  assert.equal((m as unknown as { x: number }).x, 200);
});

test("delete tombstones; a stale in-flight put cannot resurrect", () => {
  const room = new Room("doc:p/d1");
  room.join(new FakeConn("A"), PRES);
  room.applyOps("A", [put("m1", "A", 5)]);
  room.applyOps("A", [del("m1", "A", 6)]);
  const zombie = room.applyOps("B", [put("m1", "B", 4)]); // older than the delete
  assert.equal(zombie.length, 0, "stale put rejected");
  assert.equal(room.snapshot().markups["d1"]?.length ?? 0, 0);
});

test("reconnect with a covered `since` returns a delta, not a full snapshot", () => {
  const room = new Room("doc:p/d1");
  const a = new FakeConn("A");
  room.join(a, PRES);
  room.applyOps("A", [put("m1", "A", 1)]); // clock 1
  room.applyOps("A", [put("m2", "A", 2)]); // clock 2
  room.applyOps("A", [put("m3", "A", 3)]); // clock 3

  const b = new FakeConn("B");
  const res = room.join(b, PRES, 1); // "I have up to clock 1"
  assert.equal(res.kind, "delta");
  if (res.kind !== "delta") return;
  assert.equal(res.ops.length, 2, "only m2 + m3 replayed");
  assert.equal(res.clock, 3);
});

test("reconnect with an uncovered `since` falls back to a full snapshot", () => {
  const room = new Room("doc:p/d1", {
    maxMembers: 0,
    oplogLimit: 1, // tiny: only the newest op stays in the window
    tombstoneGraceMs: 0,
    now: () => 0,
  });
  room.join(new FakeConn("A"), PRES);
  room.applyOps("A", [put("m1", "A", 1)]);
  room.applyOps("A", [put("m2", "A", 2)]);
  room.applyOps("A", [put("m3", "A", 3)]); // op-log now holds clock 3 only
  const res = room.join(new FakeConn("B"), PRES, 1); // needs clocks 2,3 but 2 was trimmed → gap
  assert.equal(res.kind, "welcome");
});

test("room enforces its membership cap", () => {
  const room = new Room("doc:p/d1", {
    maxMembers: 1,
    oplogLimit: 100,
    tombstoneGraceMs: 0,
    now: () => 0,
  });
  room.join(new FakeConn("A"), PRES);
  assert.throws(() => room.join(new FakeConn("B"), PRES), RoomFullError);
});

test("layers op is whole-list LWW and lands in the snapshot", () => {
  const room = new Room("doc:p/d1");
  room.join(new FakeConn("A"), PRES);
  const layers = [{ id: "L1", name: "Layer 1", visible: true, locked: false, printable: true }];
  room.applyOps("A", [{ kind: "layers", docId: "d1", layers, ts: 1, author: "A" }]);
  assert.deepEqual(room.snapshot().layers["d1"], layers);
});

test("leave drains the room and fires onEmpty", () => {
  let emptied = "";
  const room = new Room("doc:p/d1", {
    maxMembers: 0,
    oplogLimit: 100,
    tombstoneGraceMs: 0,
    now: () => 0,
  }, { onEmpty: (id) => (emptied = id) });
  const a = new FakeConn("A");
  room.join(a, PRES);
  room.leave("A");
  assert.equal(emptied, "doc:p/d1");
});

test("sweep removes tombstones past the grace window", () => {
  let clock = 1000;
  const room = new Room("doc:p/d1", {
    maxMembers: 0,
    oplogLimit: 100,
    tombstoneGraceMs: 100,
    now: () => clock,
  });
  room.join(new FakeConn("A"), PRES);
  room.applyOps("A", [put("m1", "A", 1)]);
  room.applyOps("A", [del("m1", "A", 2)]); // tombstone at t=1000
  assert.equal(room.sweep(), 0, "still within grace");
  clock = 2000; // well past grace
  assert.equal(room.sweep(), 1, "tombstone swept");
});
