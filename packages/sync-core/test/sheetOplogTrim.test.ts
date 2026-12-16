/**
 * A reconnect is answered with a DELTA only when the op-logs still cover its `since` — otherwise a
 * full snapshot. Never a delta silently missing ops.
 *
 * ⚠⚠ The defect this file exists for: trimming the SHEET op-log at `oplogLimit` did not move the
 * room's coverage mark (`oldestClock`), which only the markup log advanced. In a sheet room it
 * therefore never moved, and after `oplogLimit` sheet ops a client reconnecting from before the
 * trimmed entries was sent a delta lacking them — and, believing itself caught up, never asked for
 * anything more. Reproduced first with `oplogLimit: 3`, six rows and `since: 1`: a delta of r4..r6.
 *
 * The invariant checked here, for EVERY `since` the room could be asked about: either a welcome,
 * or a delta that carries the current winner of every entity written after `since`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG } from "../src/room.ts";
import { ALL, entityKey, makeGrant } from "@amalgative/protocol";
import type { CommentOp, Grant, RowOp, ServerMsg, SheetOp } from "@amalgative/protocol";

const SHEET = "sh1";
const MEMBER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });

function room(oplogLimit: number): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, oplogLimit, now: () => 1000 });
  r.setDerivedColumns(SHEET, []);
  return r;
}
let joiner = 0;
function rejoin(r: Room, since: number) {
  const id = `J${joiner++}`;
  const sent: ServerMsg[] = [];
  r.setSheetGrant(id, MEMBER);
  const res = r.join({ id, send: (m: ServerMsg) => void sent.push(m), close: () => {} }, { name: "n", color: "#fff" }, since);
  r.leave(id);
  return res;
}
const row = (rowId: string, ts: number): RowOp => ({ kind: "row", sheetId: SHEET, rowId, parentId: null, order: "a0", ts, author: "A" });
const cell = (rowId: string, value: string, ts: number): SheetOp => ({
  kind: "cell",
  sheetId: SHEET,
  rowId,
  columnId: "c1",
  value,
  ts,
  author: "A",
});
const key = (op: SheetOp) => JSON.stringify(op);

/**
 * Apply ops ONE PER BATCH, so op n is accepted at clock n (when it wins), and remember for each
 * entity the winning op and the clock it won at — what a complete delta must carry.
 */
function drive(r: Room, ops: SheetOp[], startClock = 0) {
  const winners = new Map<string, { op: SheetOp; clock: number }>();
  let clock = startClock;
  for (const op of ops) {
    if (r.applySheetOps("A", [op], MEMBER).accepted.length === 1) {
      clock += 1;
      // Kind first: rows and cells are separate collections in the room, as here.
      const entity = `${op.kind === "cell" ? "cell" : "row"}|${entityKey(op).id}`;
      winners.set(entity, { op, clock });
    }
  }
  return { winners, clock };
}

/** For every `since` in 0..clock: a welcome, or a delta holding every winner newer than `since`. */
function assertNoIncompleteDelta(r: Room, winners: Map<string, { op: SheetOp; clock: number }>, clock: number) {
  const deltas: number[] = [];
  for (let since = 0; since <= clock; since++) {
    const res = rejoin(r, since);
    if (res.kind === "welcome") continue;
    deltas.push(since);
    const got = new Set(r.sheetOpsSince(since, MEMBER).map(key));
    for (const [entity, w] of winners) {
      if (w.clock > since) assert.ok(got.has(key(w.op)), `a delta from since=${since} is missing ${entity}'s winner (clock ${w.clock})`);
    }
  }
  return deltas;
}

test("⚠⚠ the reproduction: oplogLimit 3, six rows — a reconnect from since=1 gets a SNAPSHOT, not a delta of r4..r6", () => {
  const r = room(3);
  for (let i = 1; i <= 6; i++) r.applySheetOps("A", [row(`r${i}`, i)], MEMBER);
  const res = rejoin(r, 1);
  assert.equal(res.kind, "welcome", `answered with a delta of ${r.sheetOpsSince(1, MEMBER).map((o) => (o as RowOp).rowId)}`);
});

test("⚠⚠ at the boundary: the last forgotten clock is answered with a snapshot, the next with a complete delta", () => {
  const r = room(3);
  for (let i = 1; i <= 6; i++) r.applySheetOps("A", [row(`r${i}`, i)], MEMBER); // clocks 1..6; 1..3 trimmed
  assert.equal(rejoin(r, 0).kind, "welcome");
  assert.equal(rejoin(r, 2).kind, "welcome", "a since that needs clock 3 — trimmed — got a delta");
  const at3 = rejoin(r, 3);
  assert.equal(at3.kind, "delta", "a since the log covers fell back to a snapshot");
  assert.deepEqual(r.sheetOpsSince(3, MEMBER).map((o) => (o as RowOp).rowId), ["r4", "r5", "r6"]);
  const at6 = rejoin(r, 6);
  assert.equal(at6.kind, "delta");
  assert.deepEqual(r.sheetOpsSince(6, MEMBER), []);
});

test("⚠⚠ one BATCH that trims several entries at once: coverage moves past the LAST of them", () => {
  const r = room(3);
  // Six rows in one frame: clocks 1..6, and one trim drops 1..3 together.
  r.applySheetOps("A", [1, 2, 3, 4, 5, 6].map((i) => row(`r${i}`, i)), MEMBER);
  for (const since of [0, 1, 2]) assert.equal(rejoin(r, since).kind, "welcome", `since=${since} got a delta missing clock 3`);
  assert.equal(rejoin(r, 3).kind, "delta");
  assert.deepEqual(r.sheetOpsSince(3, MEMBER).map((o) => (o as RowOp).rowId), ["r4", "r5", "r6"]);
});

test("⚠⚠ every since, over a long mixed run with LWW overwrites: never a delta missing a winner", () => {
  const r = room(7);
  const ops: SheetOp[] = [];
  let ts = 1;
  for (let i = 0; i < 40; i++) {
    ops.push(row(`r${i % 5}`, ts++));
    ops.push(cell(`r${i % 3}`, `v${i}`, ts++));
    if (i % 4 === 0) ops.push(cell(`r${i % 3}`, `stale${i}`, 1)); // loses: no clock, no entry
  }
  const { winners, clock } = drive(r, ops);
  const deltas = assertNoIncompleteDelta(r, winners, clock);
  // The control: the log still serves deltas at all — the newest `oplogLimit` clocks' worth.
  assert.deepEqual(deltas, [clock - 7, clock - 6, clock - 5, clock - 4, clock - 3, clock - 2, clock - 1, clock]);
});

test("⚠ a comment ticks the clock and logs nothing — that is not a gap: coverage is what was DROPPED", () => {
  const r = room(2);
  r.applySheetOps("A", [row("r1", 1)], MEMBER); // clock 1
  r.applySheetOps("A", [row("r2", 2)], MEMBER); // clock 2
  const post: CommentOp = { kind: "post", commentId: "c1", stamp: { ts: 3, author: "ann" }, rowId: "r1", parentId: null, author: "ann", at: 1, body: "x" };
  r.applyCommentOps("A", [post], MEMBER); // clock 3, no sheet entry
  r.applySheetOps("A", [row("r3", 4)], MEMBER); // clock 4 — trims clock 1
  r.applySheetOps("A", [row("r4", 5)], MEMBER); // clock 5 — trims clock 2
  assert.equal(rejoin(r, 1).kind, "welcome");
  // since=2: needs clocks 3..5 — 3 is a comment (sent whole on every join), 4 and 5 are logged.
  assert.equal(rejoin(r, 2).kind, "delta", "a clock with no entry was counted as a gap");
  assert.deepEqual(r.sheetOpsSince(2, MEMBER).map((o) => (o as RowOp).rowId), ["r3", "r4"]);
});

test("the markup log keeps its own behaviour: an uncovered since is a snapshot, a covered one a delta", () => {
  const r = new Room("doc:p/d1", { ...DEFAULT_ROOM_CONFIG, oplogLimit: 2, now: () => 0 });
  const put = (id: string, ts: number) => ({
    kind: "put" as const,
    docId: "d1",
    markup: { id, type: "cloud", page: 0, points: [], author: "A", createdAt: ts, style: {} } as never,
    ts,
    author: "A",
  });
  for (let i = 1; i <= 4; i++) r.applyOps("A", [put(`m${i}`, i)]);
  const join = (since: number) =>
    r.join({ id: `M${since}`, send: () => {}, close: () => {} }, { name: "n", color: "#fff" }, since).kind;
  assert.equal(join(1), "welcome");
  assert.equal(join(2), "delta");
});
