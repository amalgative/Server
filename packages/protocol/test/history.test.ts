/**
 * §13.4's history schema and its narrowing.
 *
 * ⚠⚠ **The narrowing is the reason this file exists.** History is a second path to
 * the same cell values: an entry carries the value before a change and the value
 * after it, so a reader outside §14.2's filter who sees one reconstructs the
 * programme an entry at a time. Every test below is written as the probe somebody
 * trying that would send.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DENY_ALL,
  HistoryEntrySchema,
  narrowHistory,
  some,
  type Grant,
  type HistoryEntry,
} from "../src/index.ts";

const entry = (over: Partial<HistoryEntry> = {}): HistoryEntry =>
  HistoryEntrySchema.parse({
    id: "h1",
    sheetId: "sht_1",
    at: 1_800_000_000_000,
    author: "ann@x",
    kind: "cell",
    rowId: "row_mine",
    columnId: "col_ok",
    before: "old",
    after: "new",
    ...over,
  });

/** A dynamic-view recipient: one row, one column. */
const narrowGrant: Grant = {
  role: "viewer",
  rows: some(["row_mine"]),
  columns: some(["col_ok"]),
  editableColumns: some([]),
  seesRoster: false,
};

const wideGrant: Grant = {
  role: "editor",
  rows: { kind: "all" },
  columns: { kind: "all" },
  editableColumns: { kind: "all" },
  seesRoster: true,
};

test("a reader who may see the row and column gets the entry — the control", () => {
  assert.equal(narrowHistory([entry()], narrowGrant).length, 1);
  assert.equal(narrowHistory([entry()], wideGrant).length, 1);
});

test("⚠⚠ an entry for an INVISIBLE ROW is dropped WHOLE, values and all", () => {
  // The probe: read the history of a row §14.2 filtered you out of. A "narrowed"
  // entry with its values stripped would still say that row exists, that it
  // changed, when, and by whom — and row existence is exactly what §14.2 withholds.
  const hidden = entry({ id: "h2", rowId: "row_theirs" });
  const out = narrowHistory([hidden], narrowGrant);
  assert.deepEqual(out, [], "a hidden row's history reached the reader");
  // Nothing of it survives — asserted on the serialised result, so a partially
  // blanked entry could not pass.
  assert.equal(JSON.stringify(out).includes("row_theirs"), false);
  assert.equal(JSON.stringify(out).includes("old"), false);
});

test("⚠⚠ an entry for an INVISIBLE COLUMN is dropped whole too", () => {
  // The subtler probe: a row you CAN see, a column you cannot. The value is the
  // payload, so blanking the column id would leak it anyway.
  const out = narrowHistory([entry({ id: "h3", columnId: "col_secret" })], narrowGrant);
  assert.deepEqual(out, []);
  assert.equal(JSON.stringify(out).includes("old"), false);
});

test("⚠ a rowDelete is filtered on the ROW axis, though it carries no value", () => {
  // It has no column and no payload, and it is still "this row existed and is
  // gone" — the same disclosure by a quieter route.
  const del = entry({ id: "h4", kind: "rowDelete", rowId: "row_theirs", columnId: undefined, before: undefined, after: undefined });
  assert.deepEqual(narrowHistory([del], narrowGrant), []);
  // The control: a rowDelete for a VISIBLE row survives, so the assertion above is
  // not passing because rowDeletes are dropped wholesale.
  const mine = entry({ id: "h5", kind: "rowDelete", rowId: "row_mine", columnId: undefined, before: undefined, after: undefined });
  assert.equal(narrowHistory([mine], narrowGrant).length, 1);
});

test("⚠ DENY_ALL receives nothing at all — the shared constant, not a hand-made one", () => {
  // ⚠ The first draft of this test built its own `{ kind: "none" }`, which is not an
  // `Allow` at all — the type is `all | some`, and an empty `some` is how "nothing"
  // is said. It crashed rather than denying, which is worth knowing: `allows` reads
  // `a.ids` on anything that is not `all`, so a malformed grant throws instead of
  // failing closed. Using the exported constant is what a caller should do anyway.
  assert.deepEqual(narrowHistory([entry(), entry({ id: "h6", rowId: "row_theirs" })], DENY_ALL), []);
});

test("⚠ a mixed batch keeps only what is allowed, and keeps it intact", () => {
  const batch = [
    entry({ id: "a", rowId: "row_mine", columnId: "col_ok" }),
    entry({ id: "b", rowId: "row_theirs", columnId: "col_ok" }),
    entry({ id: "c", rowId: "row_mine", columnId: "col_secret" }),
  ];
  const out = narrowHistory(batch, narrowGrant);
  assert.deepEqual(out.map((e) => e.id), ["a"]);
  // The survivor is unmodified — narrowing drops, it does not redact.
  assert.equal(out[0]!.before, "old");
  assert.equal(out[0]!.after, "new");
});

test("⚠ a cell value is passed through UNINTERPRETED, whatever shape it is", () => {
  // The same discipline `sheet.ts` applies: this repo has never parsed a cell.
  const odd = entry({ id: "h7", before: { tags: ["a", "b"] }, after: null });
  const parsed = HistoryEntrySchema.parse(odd);
  assert.deepEqual(parsed.before, { tags: ["a", "b"] });
  assert.equal(parsed.after, null);
});

test("an entry missing its invariants cannot be minted", () => {
  for (const bad of [
    { rowId: "" },
    { id: "" },
    { sheetId: "" },
    { kind: "somethingElse" },
    { at: -1 },
  ]) {
    assert.equal(HistoryEntrySchema.safeParse({ ...entry(), ...bad }).success, false, JSON.stringify(bad));
  }
  // ⚠ `author: null` IS valid — it means nobody was identified, which is the
  // ordinary solo case and must not be an error.
  assert.equal(HistoryEntrySchema.safeParse({ ...entry(), author: null }).success, true);
});

test("⚠ an unknown field is REFUSED — the schema is strict", () => {
  // A newer client inventing a field must not have it silently stored as though
  // this build understood it.
  assert.equal(HistoryEntrySchema.safeParse({ ...entry(), severity: "high" }).success, false);
});
