/**
 * The `scenario` op in a sheet room — Sequence 0.6.6's shared scenarios, wire 1.4.0.
 *
 * The claims, each with the control that keeps it honest:
 *  - a full member's scenario parts are stored, fanned out and served to a joiner; the LATER write
 *    wins per PART, and an UNSHARE (a null header) is a winner an older share cannot beat — kept
 *    through a sweep, persisted, and hydrated with its stamp;
 *  - it is not §13.4 history;
 *  - the welcome carries every winning part to a FULL member, null headers included and cleared
 *    (null) row parts left out — and nothing, not even the key, to anybody else;
 *  - each scenario op travels in a frame of its OWN, after everything else — live and in the
 *    reconnect delta;
 *  - the op-log keeps at most ONE entry per scenario part (a part can weigh 256 KiB);
 *  - the write gate, in order: a writing role, then a full member (both `role`), then the sharer
 *    (`not-sharer`), then the size (`too-large`) — against the host's VERIFIED identity when it
 *    passes one, else the person the op's `author` names;
 *  - a reader narrowed on either axis is never sent one, by any path.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG, sheetOpFrames, identityOf, SCENARIO_OP_REFUSE_BYTES } from "../src/room.ts";
import { ALL, DENY_ALL, entityKey, makeGrant, some } from "@amalgative/protocol";
import type {
  CellOp,
  ColumnOp,
  Grant,
  RecurrenceOp,
  ResourceCalendarOp,
  RowOp,
  ScenarioOp,
  ServerMsg,
  SheetOp,
} from "@amalgative/protocol";

const SHEET = "sh1";
const SCN = "scn_1";

function room(): Room {
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  r.setDerivedColumns(SHEET, []);
  return r;
}

function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}
const presence = { name: "n", color: "#fff" };
const sheetFrames = (c: ReturnType<typeof conn>) =>
  c.sent.filter((m) => m.t === "sheetOp") as Extract<ServerMsg, { t: "sheetOp" }>[];
const scenarioOpsIn = (c: ReturnType<typeof conn>) =>
  sheetFrames(c).flatMap((f) => f.ops).filter((o): o is ScenarioOp => o.kind === "scenario");

/** A header naming `sharedBy`, listing `parts` revs. */
const header = (sharedBy: string, parts: string[] = ["a1"], name = "Late steel") => ({
  v: 1,
  name,
  note: "",
  createdAt: "2026-10-20",
  createdBy: sharedBy,
  sharedBy,
  sharedByName: sharedBy,
  sharedAt: 1,
  columns: [],
  schedule: {},
  recurrences: {},
  parts,
});
const rowsPart = (rev: string) => ({ rev, rows: [{ id: "r1", cells: { dur: "5d" } }] });

const scn = (
  part: number,
  value: Record<string, unknown> | null,
  ts: number,
  author = "ann#s1",
  scenarioId = SCN,
): ScenarioOp => ({ kind: "scenario", sheetId: SHEET, scenarioId, part, value, ts, author });

/** Ann shares SCN: the row part, then the header — Sequence's order. */
const share = (ts = 10, author = "ann#s1"): ScenarioOp[] => [
  scn(1, rowsPart("a1"), ts, author),
  scn(0, header(identityOf(author)), ts + 1, author),
];

const row = (rowId: string, ts = 1): RowOp => ({ kind: "row", sheetId: SHEET, rowId, parentId: null, order: "a0", ts, author: "ann#s1" });
const cell = (rowId: string, columnId: string, value: string, ts = 1): CellOp => ({
  kind: "cell",
  sheetId: SHEET,
  rowId,
  columnId,
  value,
  ts,
  author: "ann#s1",
});
const col = (columnId: string, ts: number): ColumnOp => ({
  kind: "column",
  sheetId: SHEET,
  columnId,
  value: { name: columnId, type: "text", options: {} },
  after: null,
  ts,
  author: "ann#s1",
});
const cal = (resourceId: string, ts: number): ResourceCalendarOp => ({
  kind: "resourceCalendar",
  sheetId: SHEET,
  resourceId,
  value: null,
  ts,
  author: "ann#s1",
});
const rec = (rowId: string, ts: number): RecurrenceOp => ({ kind: "recurrence", sheetId: SHEET, rowId, value: null, ts, author: "ann#s1" });

/** A member of the sheet — what `permissionModel.ts` issues to membership. */
const MEMBER: Grant = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });
/** A member whose role is read-only. */
const VIEWER: Grant = makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true });
/** Every row, some columns. */
const COLS_NARROW: Grant = makeGrant({ role: "editor", rows: ALL, columns: some(["name", "dur"]), editableColumns: ALL, seesRoster: true });
/** Some rows, every column. */
const ROWS_NARROW: Grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: ALL, editableColumns: ALL, seesRoster: true });
/** Some rows, some columns — §14.2's subcontractor. */
const VIEW: Grant = makeGrant({ role: "editor", rows: some(["r1"]), columns: some(["name"]), editableColumns: ["name"] });
const NARROWED: [string, Grant][] = [
  ["column-narrowed", COLS_NARROW],
  ["row-narrowed", ROWS_NARROW],
  ["a view", VIEW],
  ["DENY_ALL", DENY_ALL],
];

/** The scenario parts one reader is served, as `scenarioId:part` → op. */
function scenariosFor(r: Room, grant: Grant): Record<string, ScenarioOp> {
  const out: Record<string, ScenarioOp> = {};
  for (const op of r.sheetSnapshot(grant)[SHEET]?.scenarios ?? []) out[`${op.scenarioId}:${op.part}`] = op;
  return out;
}
const reasons = (res: ReturnType<Room["applySheetOps"]>) => res.refused.map((x) => (x.reason.ok ? "ok" : x.reason.reason));

// ---------------------------------------------------------------------------
// Store and relay — the control that it works at all
// ---------------------------------------------------------------------------

test("a member's shared scenario is accepted, fanned out to a peer member part by part, and served to a joiner", () => {
  const r = room();
  const a = conn("A");
  const b = conn("B");
  r.setSheetGrant("A", MEMBER);
  r.setSheetGrant("B", MEMBER);
  r.join(a, presence);
  r.join(b, presence);

  const res = r.applySheetOps("A", share(), MEMBER);
  assert.equal(res.accepted.length, 2);
  assert.deepEqual(res.refused, []);
  assert.deepEqual(scenarioOpsIn(b), share(), "the peer was not sent the parts, whole and in order");
  assert.equal(sheetFrames(a).length, 0, "the author was echoed to");
  assert.deepEqual(scenariosFor(r, MEMBER), { [`${SCN}:1`]: share()[0], [`${SCN}:0`]: share()[1] }, "a joiner is not served it");
});

test("⚠ later write wins per PART: an older part is not applied, relayed or served — and the other parts are untouched", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [...share(10), scn(2, rowsPart("b1"), 12)], MEMBER);
  const framesBefore = sheetFrames(b).length;
  // A late, older version of part 1 — the reconnect replay of an edit since superseded.
  assert.equal(r.applySheetOps("A", [scn(1, rowsPart("OLD"), 5)], MEMBER).accepted.length, 0);
  assert.equal(sheetFrames(b).length, framesBefore, "the losing write was relayed");
  assert.equal(scenariosFor(r, MEMBER)[`${SCN}:1`]?.value?.rev, "a1");
  // A newer part 1 replaces it, whole — and part 2 and the header are their own entities.
  r.applySheetOps("A", [scn(1, rowsPart("a2"), 20)], MEMBER);
  const now = scenariosFor(r, MEMBER);
  assert.deepEqual(now[`${SCN}:1`], scn(1, rowsPart("a2"), 20));
  assert.deepEqual(now[`${SCN}:2`], scn(2, rowsPart("b1"), 12));
  assert.deepEqual(now[`${SCN}:0`], share(10)[1]);
});

test("⚠⚠ an UNSHARE (null header) wins, is kept through a sweep, and an OLDER share never brings the scenario back", () => {
  const r = room();
  r.applySheetOps("A", share(10), MEMBER);
  // Sequence's unshare: the header's null FIRST, then the parts cleared.
  assert.equal(r.applySheetOps("A", [scn(0, null, 20), scn(1, null, 21)], MEMBER).accepted.length, 2);
  assert.deepEqual(scenariosFor(r, MEMBER), { [`${SCN}:0`]: scn(0, null, 20) }, "the unshare was not served (or a null part was)");
  // A late, older share — a reconnect's replay of the original — must lose. The reason it is not a tombstone.
  assert.equal(r.applySheetOps("A", share(10), MEMBER).accepted.length, 0);
  r.sweep();
  assert.deepEqual(scenariosFor(r, MEMBER), { [`${SCN}:0`]: scn(0, null, 20) }, "the sweep forgot the unshare");
  assert.equal(r.applySheetOps("A", share(12), MEMBER).accepted.length, 0, "an older share resurrected it after a sweep");
  // The null PART is kept too, so an older row part cannot come back underneath.
  assert.deepEqual(
    [...r.persistedSnapshot().sheet![SHEET]!.scenarios!].sort((x, y) => x.part - y.part),
    [scn(0, null, 20), scn(1, null, 21)],
    "the persisted copy lost a null",
  );
  // The control: a NEWER share does bring it back.
  assert.equal(r.applySheetOps("A", share(30), MEMBER).accepted.length, 2);
  assert.equal(scenariosFor(r, MEMBER)[`${SCN}:0`]?.value?.name, "Late steel");
});

test("⚠ a scenario part, a row spelling its key and a cell spelling its key are three entities", () => {
  const r = room();
  r.applySheetOps(
    "A",
    [row(`scenario:${SCN}:0`, 99), row(`scenario:${SCN}`, 99), cell(`scenario:${SCN}`, "0", "x", 99), ...share(2)],
    MEMBER,
  );
  const state = r.sheetSnapshot(MEMBER)[SHEET]!;
  assert.deepEqual(state.rows.map((o) => o.rowId).sort(), [`scenario:${SCN}`, `scenario:${SCN}:0`]);
  assert.equal(state.cells.length, 1);
  assert.deepEqual(Object.keys(scenariosFor(r, MEMBER)).sort(), [`${SCN}:0`, `${SCN}:1`], "the older part lost to a row or a cell");
});

test("a scenario op is not §13.4 history; the rows and cells beside it are", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), ...share(2), cell("r1", "dur", "5d", 4), scn(0, null, 5)], MEMBER);
  assert.deepEqual(r.sheetHistoryFor(MEMBER).map((e) => e.kind), ["row", "cell"]);
});

test("a sheet with no scenarios serves and persists exactly what it did before wire 1.4.0", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1), cell("r1", "c1", "x", 2)], MEMBER);
  assert.equal("scenarios" in r.sheetSnapshot(MEMBER)[SHEET]!, false);
  assert.equal("scenarios" in r.persistedSnapshot().sheet![SHEET]!, false);
});

// ---------------------------------------------------------------------------
// The welcome
// ---------------------------------------------------------------------------

test("⚠⚠ the welcome: every winning part to a FULL member, NULL headers included, cleared row parts left out", () => {
  const r = room();
  r.applySheetOps("A", [...share(10), scn(2, rowsPart("b1"), 11)], MEMBER);
  // A second scenario, shared and then unshared.
  r.applySheetOps("A", [scn(1, rowsPart("z"), 12, "ann#s1", "scn_gone"), scn(0, header("ann"), 13, "ann#s1", "scn_gone")], MEMBER);
  r.applySheetOps("A", [scn(0, null, 14, "ann#s1", "scn_gone"), scn(1, null, 15, "ann#s1", "scn_gone")], MEMBER);
  // The first scenario got shorter: its part 2 cleared.
  r.applySheetOps("A", [scn(2, null, 16)], MEMBER);

  const served = scenariosFor(r, MEMBER);
  assert.deepEqual(Object.keys(served).sort(), [`${SCN}:0`, `${SCN}:1`, "scn_gone:0"]);
  assert.equal(served["scn_gone:0"]?.value, null, "the joiner was not told the scenario was unshared");
  // A viewer member reads it too — reading does not ask the role.
  assert.deepEqual(Object.keys(scenariosFor(r, VIEWER)).sort(), [`${SCN}:0`, `${SCN}:1`, "scn_gone:0"]);
  // …and nobody narrowed on either axis gets the key at all.
  for (const [why, g] of NARROWED) {
    assert.equal(r.sheetSnapshot(g)[SHEET]?.scenarios, undefined, `${why} was served scenarios`);
  }
});

test("a sheet holding ONLY scenarios appears to a full member — and not at all to a narrowed reader", () => {
  const r = room();
  r.applySheetOps("A", share(), MEMBER);
  assert.deepEqual(Object.keys(r.sheetSnapshot(MEMBER)), [SHEET]);
  for (const [why, g] of NARROWED) {
    assert.equal(r.sheetSnapshot(g)[SHEET], undefined, `an empty sheet entry told ${why} the sheet holds something`);
  }
});

// ---------------------------------------------------------------------------
// Frames — each scenario op alone, last
// ---------------------------------------------------------------------------

test("sheetOpFrames: [columns?, rest?, ...alone] — every scenario op alone, in order among calendars and patterns", () => {
  assert.deepEqual(sheetOpFrames([scn(0, null, 1)]), [[scn(0, null, 1)]]);
  const mixed: SheetOp[] = [scn(1, rowsPart("a1"), 1), row("r1"), rec("r1", 2), col("c1", 3), scn(0, header("ann"), 4), cell("r1", "c1", "x"), cal("res_a", 5)];
  assert.deepEqual(sheetOpFrames(mixed), [
    [col("c1", 3)],
    [row("r1"), cell("r1", "c1", "x")],
    [scn(1, rowsPart("a1"), 1)],
    [rec("r1", 2)],
    [scn(0, header("ann"), 4)],
    [cal("res_a", 5)],
  ]);
});

test("⚠⚠ live fan-out: each scenario part arrives in a frame of its OWN, after the batch's rows and cells", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", [scn(1, rowsPart("a1"), 1), row("r1", 2), scn(0, header("ann"), 3), cell("r1", "dur", "x", 4), col("c_new", 5)], MEMBER);
  assert.deepEqual(sheetFrames(b).map((f) => f.ops.map((o) => (o.kind === "scenario" ? `scenario:${o.part}` : o.kind))), [
    ["column"],
    ["row", "cell"],
    ["scenario:1"],
    ["scenario:0"],
  ]);
});

test("⚠⚠ reconnect delta: sheetOpsSince split by sheetOpFrames puts each missed scenario part alone, last", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1)], MEMBER);
  const since = 1;
  r.applySheetOps("A", [scn(1, rowsPart("a1"), 2)], MEMBER);
  r.applySheetOps("A", [cell("r1", "dur", "x", 3)], MEMBER);
  r.applySheetOps("A", [scn(0, header("ann"), 4)], MEMBER);
  r.applySheetOps("A", [cal("res_a", 5)], MEMBER);
  r.applySheetOps("A", [cell("r1", "name", "y", 6)], MEMBER);
  const frames = sheetOpFrames(r.sheetOpsSince(since, MEMBER));
  assert.deepEqual(
    frames.map((f) => f.map((o) => (o.kind === "scenario" ? `scenario:${o.part}` : o.kind))),
    [["cell", "cell"], ["scenario:1"], ["scenario:0"], ["resourceCalendar"]],
  );
});

// ---------------------------------------------------------------------------
// The op-log — at most one entry per scenario part
// ---------------------------------------------------------------------------

test("⚠⚠ the op-log keeps ONE entry per scenario part: an edit replaces the superseded one; a delta still carries the newest", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1)], MEMBER);
  const before = 1;
  r.applySheetOps("A", share(10), MEMBER);
  const midway = r.sheetOpsSince(0, MEMBER).length;
  // The sharer edits for an afternoon: every edit re-sends part 1 and the header.
  for (let i = 0; i < 50; i++) {
    r.applySheetOps("A", [scn(1, rowsPart(`a${i}`), 20 + 2 * i), scn(0, header("ann", [`a${i}`]), 21 + 2 * i)], MEMBER);
  }
  const log = r.sheetOpsSince(0, MEMBER);
  assert.equal(log.length, midway, "superseded scenario parts stayed in the op-log");
  assert.deepEqual(
    log.map((o) => (o.kind === "scenario" ? `${o.part}@${o.ts}` : o.kind)),
    ["row", "1@118", "0@119"],
    "the op-log does not hold the newest of each part",
  );
  // A client that left before the share, and one that left halfway, both catch up on the newest.
  const tail = (since: number) => r.sheetOpsSince(since, MEMBER).map((o) => (o.kind === "scenario" ? `${o.part}@${o.ts}` : o.kind));
  assert.deepEqual(tail(before), ["1@118", "0@119"]);
  assert.deepEqual(tail(40), ["1@118", "0@119"]);
  // A LOSING write removes nothing.
  r.applySheetOps("A", [scn(1, rowsPart("stale"), 3)], MEMBER);
  assert.deepEqual(tail(0), ["row", "1@118", "0@119"]);
  // The control: other kinds are not coalesced — two writes of one cell both stay.
  r.applySheetOps("A", [cell("r1", "dur", "1", 200)], MEMBER);
  r.applySheetOps("A", [cell("r1", "dur", "2", 201)], MEMBER);
  assert.equal(r.sheetOpsSince(0, MEMBER).filter((o) => o.kind === "cell").length, 2);
  // …and another scenario's part 1, or this one's part 2, is not mistaken for the same entity.
  r.applySheetOps("A", [scn(1, rowsPart("x"), 300, "ann#s1", "scn_2"), scn(2, rowsPart("y"), 301)], MEMBER);
  assert.deepEqual(tail(0).filter((x) => x !== "row" && x !== "cell"), ["1@118", "0@119", "1@300", "2@301"]);
});

test("⚠⚠ the dedupe's mid-log holes never make a reconnect miss anything: for EVERY since, a snapshot or a complete delta", () => {
  // A small log, a sharer editing for a while, cells between, an unshare and a re-share, and late
  // stale writes. `sheetOplogTrim.test.ts`'s invariant, with the dedupe removing entries mid-log.
  const r = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, oplogLimit: 6, now: () => 1000 });
  r.setDerivedColumns(SHEET, []);
  const ops: SheetOp[] = [];
  let ts = 100;
  for (let i = 0; i < 30; i++) {
    ops.push(scn(1, rowsPart(`a${i}`), ts++), scn(0, header("ann", [`a${i}`]), ts++));
    if (i % 3 === 0) ops.push(scn(2, rowsPart(`b${i}`), ts++));
    if (i % 4 === 0) ops.push(cell("r1", "dur", `${i}d`, ts++));
    if (i % 5 === 0) ops.push(scn(1, rowsPart("stale"), 1)); // loses: no clock, no entry, removes nothing
    if (i === 12) ops.push(scn(0, null, ts++), scn(1, null, ts++), scn(2, null, ts++)); // unshare
  }
  const winners = new Map<string, { op: SheetOp; clock: number }>();
  let clock = 0;
  for (const op of ops) {
    if (r.applySheetOps("A", [op], MEMBER).accepted.length !== 1) continue;
    clock += 1;
    winners.set(`${op.kind}|${entityKey(op).id}`, { op, clock });
  }
  const deltas: number[] = [];
  for (let since = 0; since <= clock; since++) {
    const res = r.join({ id: `J${since}`, send: () => {}, close: () => {} }, presence, since);
    r.leave(`J${since}`);
    if (res.kind === "welcome") continue;
    deltas.push(since);
    const got = new Set(r.sheetOpsSince(since, MEMBER).map((o) => JSON.stringify(o)));
    for (const [entity, w] of winners) {
      if (w.clock > since) assert.ok(got.has(JSON.stringify(w.op)), `a delta from since=${since} is missing ${entity} (clock ${w.clock})`);
    }
  }
  // The control: with superseded parts gone, six entries cover MORE than six clocks — so the holes
  // are really being answered with deltas, not quietly turned into snapshots.
  assert.ok(deltas.length > 7, `only ${deltas.length} sinces were answered with a delta`);
});

// ---------------------------------------------------------------------------
// The write gate — role, full member, sharer, size, in that order
// ---------------------------------------------------------------------------

test("⚠⚠ a read-only member may not share — `role`, before any sharer or size question, and nothing lands", () => {
  const r = room();
  const huge = { ...header("bob"), pad: "x".repeat(SCENARIO_OP_REFUSE_BYTES) };
  const res = r.applySheetOps("V", [...share(10), scn(0, huge, 12, "vic#s1")], VIEWER);
  assert.deepEqual(reasons(res), ["role", "role", "role"]);
  assert.deepEqual(scenariosFor(r, MEMBER), {});
});

test("⚠⚠ only a FULL member may write one: every narrowed grant is refused `role` — never `not-sharer` or `too-large`", () => {
  const r = room();
  r.applySheetOps("A", share(10), MEMBER);
  const huge = { ...header("nat"), pad: "x".repeat(SCENARIO_OP_REFUSE_BYTES) };
  for (const [why, g] of NARROWED) {
    const res = r.applySheetOps(
      "N",
      [
        scn(0, header("nat"), 50, "nat#s1", "scn_mine"), // their own share
        scn(0, null, 51, "nat#s1"), // an unshare of Ann's
        scn(0, huge, 52, "nat#s1", "scn_big"), // too large AND theirs
      ],
      g,
    );
    assert.deepEqual(reasons(res), ["role", "role", "role"], `${why} was told more than \`role\``);
  }
  assert.deepEqual(Object.keys(scenariosFor(r, MEMBER)).sort(), [`${SCN}:0`, `${SCN}:1`], "a narrowed grant wrote a scenario");
});

test("⚠⚠ not-sharer: a header must name its WRITER as the sharer — a share in a colleague's name is refused", () => {
  const r = room();
  // Bob shares a scenario claiming Ann shared it.
  const res = r.applySheetOps("B", [scn(1, rowsPart("a1"), 10, "bob#s1"), scn(0, header("ann"), 11, "bob#s1")], MEMBER);
  assert.deepEqual(reasons(res), ["not-sharer"], "the forged header was accepted");
  assert.equal(scenariosFor(r, MEMBER)[`${SCN}:0`], undefined);
  // A header with no `sharedBy` at all names nobody — refused too.
  const { sharedBy: _gone, ...anonymous } = header("bob");
  assert.deepEqual(reasons(r.applySheetOps("B", [scn(0, anonymous, 12, "bob#s1")], MEMBER)), ["not-sharer"]);
  // The control: the same header naming Bob is Bob's to share — from any of his sessions.
  assert.equal(r.applySheetOps("B", [scn(0, header("bob"), 13, "bob#s2")], MEMBER).accepted.length, 1);
});

test("⚠⚠ not-sharer: while a scenario is shared, nobody but its sharer may write ANY part of it — edit, re-share or unshare", () => {
  const r = room();
  const b = conn("B");
  r.setSheetGrant("B", MEMBER);
  r.join(b, presence);
  r.applySheetOps("A", share(10), MEMBER);
  const framesBefore = sheetFrames(b).length;
  const res = r.applySheetOps(
    "Z",
    [
      scn(1, rowsPart("bob's"), 50, "bob#s1"), // an edit of a row part
      scn(5, rowsPart("new"), 51, "bob#s1"), // a part the scenario never had
      scn(0, header("bob"), 52, "bob#s1"), // a take-over: a header that names Bob honestly
      scn(0, null, 53, "bob#s1"), // an unshare
      scn(1, null, 54, "bob#s1"), // a clear
    ],
    MEMBER,
  );
  assert.deepEqual(reasons(res), ["not-sharer", "not-sharer", "not-sharer", "not-sharer", "not-sharer"]);
  assert.equal(sheetFrames(b).length, framesBefore, "a refused write was relayed");
  assert.deepEqual(scenariosFor(r, MEMBER), { [`${SCN}:1`]: share(10)[0], [`${SCN}:0`]: share(10)[1] });
  // The control: Ann, from ANOTHER session of hers, edits and then unshares.
  assert.equal(r.applySheetOps("A", [scn(1, rowsPart("a2"), 60, "ann#s2")], MEMBER).accepted.length, 1);
  assert.equal(r.applySheetOps("A", [scn(0, null, 61, "ann#s2"), scn(1, null, 62, "ann#s2")], MEMBER).accepted.length, 2);
  // Unshared, the id is free again: Bob may share a scenario of his own under it.
  assert.equal(r.applySheetOps("B", share(70, "bob#s1"), MEMBER).accepted.length, 2);
  assert.equal(scenariosFor(r, MEMBER)[`${SCN}:0`]?.value?.sharedBy, "bob");
});

test("⚠ not-sharer holds whatever the stamp — a NEWER write from another person does not take a shared scenario", () => {
  const r = room();
  r.applySheetOps("A", share(10), MEMBER);
  assert.deepEqual(reasons(r.applySheetOps("B", [scn(0, header("bob"), 10_000, "bob#s1")], MEMBER)), ["not-sharer"]);
  // …and an OLDER write from the sharer is simply an LWW loss, not a refusal.
  const stale = r.applySheetOps("A", [scn(0, header("ann", ["old"]), 1, "ann#s9")], MEMBER);
  assert.deepEqual(stale.refused, []);
  assert.equal(stale.accepted.length, 0);
});

test("⚠ too-large: an op over SCENARIO_OP_REFUSE_BYTES is refused, and asked LAST — a non-sharer hears `not-sharer`", () => {
  const r = room();
  r.applySheetOps("A", share(10), MEMBER);
  const pad = (n: number) => ({ rev: "big", rows: [], pad: "x".repeat(n) });
  // Just over the line, from the sharer: too-large, and nothing stored.
  const over = scn(2, pad(SCENARIO_OP_REFUSE_BYTES), 20);
  assert.deepEqual(reasons(r.applySheetOps("A", [over], MEMBER)), ["too-large"]);
  assert.equal(scenariosFor(r, MEMBER)[`${SCN}:2`], undefined);
  // UTF-8 bytes, not characters: 200k three-byte characters is ~600 KB.
  const wide = scn(2, { rev: "w", rows: [], pad: "€".repeat(200_000) }, 21);
  assert.deepEqual(reasons(r.applySheetOps("A", [wide], MEMBER)), ["too-large"]);
  // The same size from somebody else is about who, not how big.
  assert.deepEqual(reasons(r.applySheetOps("B", [scn(2, pad(SCENARIO_OP_REFUSE_BYTES), 22, "bob#s1")], MEMBER)), ["not-sharer"]);
  // The control: what Sequence actually sends — up to 256 KiB — is accepted.
  const sequenceMax = scn(2, pad(256 * 1024 - 512), 23);
  assert.equal(r.applySheetOps("A", [sequenceMax], MEMBER).accepted.length, 1);
});

test("⚠⚠ a VERIFIED identity, when the host passes one, is what the sharer is checked against — not the op's author", () => {
  const r = room();
  // The author says Ann; the host vouched for Bob. A header naming Ann is not Bob's to write.
  assert.deepEqual(reasons(r.applySheetOps("B", share(10, "ann#s1"), MEMBER, "bob")), ["not-sharer"]);
  // Ann (verified) shares; Bob, forging Ann's author string, may not edit or unshare it.
  assert.equal(r.applySheetOps("A", share(20, "ann#s1"), MEMBER, "ann").accepted.length, 2);
  assert.deepEqual(
    reasons(r.applySheetOps("B", [scn(1, rowsPart("forged"), 30, "ann#s1"), scn(0, null, 31, "ann#s1")], MEMBER, "bob")),
    ["not-sharer", "not-sharer"],
    "a forged author string passed the sharer check",
  );
  // The control: the verified Ann edits it, whatever session suffix her author carries.
  assert.equal(r.applySheetOps("A", [scn(1, rowsPart("a2"), 40, "ann#other")], MEMBER, "ann").accepted.length, 1);
});

test("identityOf is Sequence's: the text before the LAST `#`; no `#`, or one only at the start, is the whole author", () => {
  assert.equal(identityOf("ann#s1"), "ann");
  assert.equal(identityOf("ann@site.example#abc12345"), "ann@site.example");
  assert.equal(identityOf("a#b#s1"), "a#b");
  assert.equal(identityOf("ann"), "ann");
  assert.equal(identityOf("#s1"), "#s1");
});

// ---------------------------------------------------------------------------
// Narrowing — a full member, or nothing, by every path
// ---------------------------------------------------------------------------

test("⚠⚠ a narrowed reader is NEVER sent a scenario — not live, not in a snapshot, not on reconnect", () => {
  const r = room();
  const readers = NARROWED.map(([why, g], i) => {
    const c = conn(`N${i}`);
    r.setSheetGrant(c.id, g);
    r.join(c, presence);
    return { why, g, c };
  });
  const viewer = conn("V");
  r.setSheetGrant("V", VIEWER);
  r.join(viewer, presence);

  r.applySheetOps("A", [row("r1", 1), cell("r1", "name", "Pour", 2), ...share(10)], MEMBER);
  r.applySheetOps("A", [scn(0, null, 20), scn(1, null, 21)], MEMBER);

  for (const { why, g, c } of readers) {
    assert.deepEqual(scenarioOpsIn(c), [], `${why} was fanned out a scenario`);
    assert.equal(r.sheetSnapshot(g)[SHEET]?.scenarios, undefined, `…or served one in a snapshot (${why})`);
    assert.deepEqual(r.sheetOpsSince(0, g).filter((o) => o.kind === "scenario"), [], `…or on reconnect (${why})`);
    assert.ok(!JSON.stringify(c.sent).includes("Late steel"), `the scenario's name reached ${why}`);
  }
  // The control: the rows and cells they may see did arrive, by all three paths, to the row-narrowed one.
  const rowNarrow = readers.find((x) => x.g === ROWS_NARROW)!;
  assert.deepEqual(sheetFrames(rowNarrow.c).flatMap((f) => f.ops).map((o) => o.kind), ["row", "cell"]);
  // …and a viewer MEMBER gets every scenario op, live: reading does not ask the role.
  assert.deepEqual(scenarioOpsIn(viewer).map((o) => `${o.part}@${o.ts}`), ["1@10", "0@11", "0@20", "1@21"]);
  assert.equal(r.sheetOpsSince(0, VIEWER).filter((o) => o.kind === "scenario").length, 2);
});

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

test("⚠⚠ scenarios are PERSISTED and come back on hydration — nulls and stamps too, so a stale share loses and the sharer holds", () => {
  const r = room();
  r.applySheetOps("A", [...share(10), scn(2, rowsPart("b1"), 12)], MEMBER);
  r.applySheetOps("A", [scn(2, null, 13)], MEMBER);
  r.applySheetOps("A", [scn(1, rowsPart("z"), 14, "ann#s1", "scn_gone"), scn(0, header("ann"), 15, "ann#s1", "scn_gone")], MEMBER);
  r.applySheetOps("A", [scn(0, null, 16, "ann#s1", "scn_gone"), scn(1, null, 17, "ann#s1", "scn_gone")], MEMBER);
  const snap = r.persistedSnapshot();
  assert.equal(snap.sheet![SHEET]!.scenarios!.length, 5, "a winner (null or not) was not persisted");

  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate(snap);
  assert.deepEqual(back.persistedSnapshot().sheet![SHEET]!.scenarios, snap.sheet![SHEET]!.scenarios);
  assert.deepEqual(Object.keys(scenariosFor(back, MEMBER)).sort(), [`${SCN}:0`, `${SCN}:1`, "scn_gone:0"]);
  // Stamps survive: an older share of the unshared one, and an older part 2, both lose.
  assert.equal(back.applySheetOps("A", [scn(0, header("ann"), 15, "ann#s1", "scn_gone")], MEMBER).accepted.length, 0);
  assert.equal(back.applySheetOps("A", [scn(2, rowsPart("b1"), 12)], MEMBER).accepted.length, 0);
  // The sharer survives: Bob still may not touch Ann's shared scenario after a restart.
  assert.deepEqual(reasons(back.applySheetOps("B", [scn(0, null, 99, "bob#s1")], MEMBER)), ["not-sharer"]);
});

test("a snapshot persisted BEFORE wire 1.4.0 (no scenarios key) still hydrates", () => {
  const r = room();
  r.applySheetOps("A", [row("r1", 1)], MEMBER);
  const snap = r.persistedSnapshot();
  assert.equal("scenarios" in snap.sheet![SHEET]!, false);
  const back = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  back.hydrate(snap);
  assert.equal(back.sheetSnapshot(MEMBER)[SHEET]?.rows.length, 1);
  assert.equal(back.sheetSnapshot(MEMBER)[SHEET]?.scenarios, undefined);
});
