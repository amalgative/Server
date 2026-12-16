/**
 * The `scenario` sheet op — Sequence 0.6.6's shared scenarios, wire 1.4.0 — at the protocol layer,
 * and the comment rules that follow a scenario's conversation.
 *
 * The claims: the vendored op has Sequence's exact shape (strict, a non-negative integer part, a
 * record or null as the value, a usable stamp); its entity key is Sequence's byte for byte, one per
 * PART, and collides with no row or cell key; a `sheetOp` frame carrying a valid one is a valid
 * client frame; a malformed one, or a near-miss kind, is still refused (which `ws-host` turns into
 * `bad_message`); and a scenario's thread (`scenario:…` in a comment's `rowId`) reaches, and takes
 * a write from, only a reader who sees every row AND every column.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  entityKey,
  ScenarioOpSchema,
  SheetOpSchema,
  SheetStateSchema,
  SHEET_SCHEMA_VERSION,
} from "../src/sheet.ts";
import { ClientMsgSchema, PROTOCOL_VERSION } from "../src/messages.ts";
import {
  ALL,
  DENY_ALL,
  isScenarioThread,
  makeGrant,
  mayCommentWrite,
  narrowComments,
  some,
} from "../src/sheetPermissions.ts";

const HEADER = { v: 1, name: "Late steel", sharedBy: "ann", sharedByName: "Ann", sharedAt: 1, parts: ["a1"] };

const scenario = (over: Record<string, unknown> = {}) => ({
  kind: "scenario",
  sheetId: "s1",
  scenarioId: "scn_1",
  part: 0,
  value: HEADER,
  ts: 3,
  author: "ann#s1",
  ...over,
});

test("a well-formed scenario op parses — a header, a row part, an UNSHARE (null header) and a cleared part", () => {
  assert.equal(ScenarioOpSchema.safeParse(scenario()).success, true);
  assert.equal(ScenarioOpSchema.safeParse(scenario({ part: 1, value: { rev: "a1", rows: [] } })).success, true);
  assert.equal(ScenarioOpSchema.safeParse(scenario({ value: null })).success, true, "an unshare was refused");
  assert.equal(ScenarioOpSchema.safeParse(scenario({ part: 7, value: null })).success, true, "a cleared part was refused");
  assert.equal(ScenarioOpSchema.safeParse(scenario({ value: {} })).success, true, "an empty record is a record");
  // …and through the union the frame actually uses.
  assert.equal(SheetOpSchema.safeParse(scenario()).success, true);
});

test("⚠ the VALUE is passed through: any record, never parsed or trimmed", () => {
  const odd = { v: 9, sharedBy: "ann", somethingNew: { nested: [1, 2] }, rows: [{ id: "r1", cells: {} }] };
  const parsed = SheetOpSchema.parse(scenario({ value: odd }));
  assert.deepEqual(parsed.kind === "scenario" && parsed.value, odd, "the value was altered in transit");
});

test("⚠⚠ a MALFORMED scenario op is refused — each way it can be wrong", () => {
  const bad: [string, Record<string, unknown>][] = [
    ["no scenarioId", { scenarioId: undefined }],
    ["an empty scenarioId", { scenarioId: "" }],
    ["no sheetId", { sheetId: undefined }],
    ["an empty sheetId", { sheetId: "" }],
    ["no part", { part: undefined }],
    ["a negative part", { part: -1 }],
    ["a fractional part", { part: 1.5 }],
    ["a string part", { part: "0" }],
    ["a string value", { value: "Late steel" }],
    ["an array value", { value: [] }],
    ["a number value", { value: 7 }],
    ["value missing", { value: undefined }],
    ["a negative ts", { ts: -1 }],
    ["a fractional ts", { ts: 1.5 }],
    ["an empty author", { author: "" }],
    ["an unknown field (strict, like Sequence's)", { rowId: "r1" }],
  ];
  for (const [why, over] of bad) {
    const op = scenario(over);
    for (const k of Object.keys(over)) if (over[k] === undefined) delete (op as Record<string, unknown>)[k];
    assert.equal(SheetOpSchema.safeParse(op).success, false, `accepted a scenario op with ${why}`);
  }
});

test("⚠ the entity key is Sequence's, byte for byte — one entity per scenario PART", () => {
  assert.deepEqual(entityKey(ScenarioOpSchema.parse(scenario())), { scope: "s1", id: "scenario:scn_1:0" });
  assert.deepEqual(entityKey(ScenarioOpSchema.parse(scenario({ part: 12 }))).id, "scenario:scn_1:12");
  // Parts of one scenario are separate entities; the same part of another scenario is too.
  assert.notDeepEqual(entityKey(ScenarioOpSchema.parse(scenario({ part: 1 }))), entityKey(ScenarioOpSchema.parse(scenario())));
  assert.notDeepEqual(
    entityKey(ScenarioOpSchema.parse(scenario({ scenarioId: "scn_2" }))),
    entityKey(ScenarioOpSchema.parse(scenario())),
  );
  assert.equal(entityKey(ScenarioOpSchema.parse(scenario({ sheetId: "s2" }))).scope, "s2");
  // ⚠ An unshare is the SAME entity as the share it beats — that is what keeps it unshared.
  assert.deepEqual(entityKey(ScenarioOpSchema.parse(scenario({ value: null }))), entityKey(ScenarioOpSchema.parse(scenario())));
  // ⚠ The key CAN be spelled by a row id, or by a cell on row `scenario:scn_1` — which is why the
  // room keeps scenarios in a collection of their own.
  const spoofRow = { kind: "row" as const, sheetId: "s1", rowId: "scenario:scn_1:0", parentId: null, order: "m", ts: 1, author: "A" };
  const spoofCell = { kind: "cell" as const, sheetId: "s1", rowId: "scenario:scn_1", columnId: "0", value: "x", ts: 1, author: "A" };
  assert.equal(entityKey(SheetOpSchema.parse(spoofRow)).id, "scenario:scn_1:0");
  assert.equal(entityKey(SheetOpSchema.parse(spoofCell)).id, "scenario:scn_1:0");
});

test("a sheetOp FRAME holding a scenario op is a valid client message", () => {
  assert.equal(ClientMsgSchema.safeParse({ t: "sheetOp", ops: [scenario()] }).success, true);
});

test("⚠⚠ the control: a near-miss kind is still refused, and one bad op refuses the whole frame", () => {
  assert.equal(ClientMsgSchema.safeParse({ t: "sheetOp", ops: [scenario({ kind: "scenarios" })] }).success, false);
  const mixed = {
    t: "sheetOp",
    ops: [{ kind: "row", sheetId: "s1", rowId: "r1", order: "m", ts: 1, author: "A" }, scenario({ part: -2 })],
  };
  assert.equal(ClientMsgSchema.safeParse(mixed).success, false);
});

test("⚠ the version: the SHEET stamp moved to 1.4.0, the handshake did not", () => {
  // 1.4.0 is a minor — a kind added, no meaning changed. PROTOCOL_VERSION is an exact-equality
  // gate at hello, and moving it would refuse every client in the field.
  assert.equal(SHEET_SCHEMA_VERSION, "1.4.0");
  assert.equal(PROTOCOL_VERSION, 1);
});

test("a sheet state persisted BEFORE 1.4.0 (no scenarios key) still parses; one with scenarios, nulls included, does too", () => {
  assert.equal(SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [] }).success, true);
  assert.equal(
    SheetStateSchema.safeParse({
      rows: [],
      cells: [],
      derivedColumnIds: [],
      scenarios: [scenario(), scenario({ scenarioId: "scn_gone", value: null }), scenario({ part: 3, value: null })],
    }).success,
    true,
  );
  assert.equal(
    SheetStateSchema.safeParse({ rows: [], cells: [], derivedColumnIds: [], scenarios: [scenario({ value: 1 })] }).success,
    false,
    "a malformed persisted scenario was accepted",
  );
});

// ---------------------------------------------------------------------------
// A scenario's conversation — §13.1's comments on a thread key in `rowId`
// ---------------------------------------------------------------------------

/** A full member: every row, every column. */
const MEMBER = makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true });
/** Every row, SOME columns — the reader today's row axis let through. */
const COLS_NARROW = makeGrant({ role: "editor", rows: ALL, columns: some(["name"]), editableColumns: ["name"] });
/** Some rows — including, contrived, the thread key itself — every column. */
const ROWS_NARROW = makeGrant({ role: "editor", rows: some(["r1", "scenario:scn_1"]), columns: ALL, editableColumns: ALL });

test("isScenarioThread: the prefix, and only the prefix — a row, the sheet thread and an unknown row are not", () => {
  assert.equal(isScenarioThread("scenario:scn_1"), true);
  assert.equal(isScenarioThread("scenario:scn_1:r1"), true);
  // ⚠ Wider than Sequence's (which wants an id after it), so a malformed key fails closed.
  assert.equal(isScenarioThread("scenario:"), true);
  assert.equal(isScenarioThread("r1"), false);
  assert.equal(isScenarioThread("row_scenario:x"), false);
  // The colon is part of the prefix: a row merely NAMED like one is an ordinary row.
  assert.equal(isScenarioThread("scenario_review"), false);
  assert.equal(isScenarioThread("scenarios"), false);
  assert.equal(isScenarioThread(null), false);
  assert.equal(isScenarioThread(undefined), false);
});

test("⚠⚠ narrowComments: a scenario thread reaches a FULL member only — not a column-narrowed reader with every row", () => {
  const ops = [
    { id: "c_row", rowId: "r1" },
    { id: "c_sheet", rowId: null },
    { id: "c_scn", rowId: "scenario:scn_1" },
    { id: "c_task", rowId: "scenario:scn_1:r1" },
  ];
  const ids = (g: Parameters<typeof narrowComments>[2]) => narrowComments(ops, (o) => o.rowId, g).map((o) => o.id);
  assert.deepEqual(ids(MEMBER), ["c_row", "c_sheet", "c_scn", "c_task"]);
  // The reader the row axis let through: rows ALL, so it "allowed" any key.
  assert.deepEqual(ids(COLS_NARROW), ["c_row", "c_sheet"], "a column-narrowed reader was sent a scenario's thread");
  // Even a row allow-list that NAMES the key (what a mention grant would have produced) is not enough.
  assert.deepEqual(ids(ROWS_NARROW), ["c_row", "c_sheet"], "a row allow-list naming the key opened the thread");
  assert.deepEqual(ids(DENY_ALL), ["c_sheet"]);
});

test("⚠⚠ mayCommentWrite: only a full member writes into a scenario thread — `row` for anyone else, `role` still first", () => {
  for (const key of ["scenario:scn_1", "scenario:scn_1:r1"]) {
    assert.deepEqual(mayCommentWrite(MEMBER, key), { ok: true });
    assert.deepEqual(mayCommentWrite(COLS_NARROW, key), { ok: false, reason: "row" }, "a column-narrowed reader could post");
    assert.deepEqual(mayCommentWrite(ROWS_NARROW, key), { ok: false, reason: "row" });
    const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true });
    assert.deepEqual(mayCommentWrite(viewer, key), { ok: false, reason: "role" });
  }
  // The control: the same column-narrowed reader still posts on a row they see, and on the sheet.
  assert.deepEqual(mayCommentWrite(COLS_NARROW, "r1"), { ok: true });
  assert.deepEqual(mayCommentWrite(COLS_NARROW, null), { ok: true });
});
