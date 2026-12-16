import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CellOpSchema,
  entityKey,
  RowDeleteOpSchema,
  RowOpSchema,
  SheetOpSchema,
  SHEET_SCHEMA_VERSION,
} from "../src/sheet.ts";

const cellOp = (over: Record<string, unknown> = {}) => ({
  kind: "cell",
  sheetId: "s1",
  rowId: "r1",
  columnId: "c1",
  value: "x",
  ts: 1,
  author: "A",
  ...over,
});

test("a well-formed cell op parses", () => {
  assert.equal(CellOpSchema.safeParse(cellOp()).success, true);
});

test("⚠ the cell VALUE is passed through, the op is not", () => {
  // The vendoring rule: validate what the server must agree about, leave the
  // payload alone. A server that parsed cell values needs a deploy every time a
  // column type gains a shape.
  for (const value of ["text", 42, true, null, ["a", "b"]]) {
    assert.equal(CellOpSchema.safeParse(cellOp({ value })).success, true, `value ${JSON.stringify(value)}`);
  }
  assert.equal(CellOpSchema.safeParse(cellOp({ nope: 1 })).success, false, "an unknown FIELD is refused");
});

test("a stamp must be a usable Lamport pair", () => {
  assert.equal(CellOpSchema.safeParse(cellOp({ ts: -1 })).success, false);
  assert.equal(CellOpSchema.safeParse(cellOp({ ts: 1.5 })).success, false);
  assert.equal(CellOpSchema.safeParse(cellOp({ author: "" })).success, false);
  assert.equal(CellOpSchema.safeParse(cellOp({ ts: 0 })).success, true, "0 is a legal Lamport start");
});

test("⚠ the entity key matches Manage's, or a write races with itself", () => {
  // If the two sides disagree about the key, the same cell is two entities and
  // a write that should have raced applies twice.
  assert.deepEqual(entityKey(CellOpSchema.parse(cellOp())), { scope: "s1", id: "r1:c1" });
  assert.deepEqual(
    entityKey(
      RowDeleteOpSchema.parse({ kind: "rowDelete", sheetId: "s1", rowId: "r1", ts: 2, author: "A" }),
    ),
    { scope: "s1", id: "r1" },
  );
});

test("two columns of one row are different entities; the row is the tombstone unit", () => {
  const a = entityKey(CellOpSchema.parse(cellOp({ columnId: "c1" })));
  const b = entityKey(CellOpSchema.parse(cellOp({ columnId: "c2" })));
  assert.notDeepEqual(a, b);
  assert.equal(a.scope, b.scope);
});

test("a row op keeps hierarchy authored and depth absent", () => {
  // Depth is derived from the parent chain; a row carrying its own depth would
  // let two clients agree about every parent and disagree about the outline.
  const parsed = RowOpSchema.safeParse({
    kind: "row",
    sheetId: "s1",
    rowId: "r1",
    order: "m",
    ts: 1,
    author: "A",
  });
  assert.equal(parsed.success, true);
  assert.equal(parsed.success && parsed.data.parentId, null, "a root row defaults to no parent");
  assert.equal(
    RowOpSchema.safeParse({ kind: "row", sheetId: "s1", rowId: "r1", order: "m", depth: 2, ts: 1, author: "A" })
      .success,
    false,
    "depth is not a wire field",
  );
});

test("the union carries exactly the seven kinds Sequence defines (wire 1.1.0 added resourceCalendar, 1.2.0 recurrence, 1.3.0 column, 1.4.0 scenario)", () => {
  const kinds = SheetOpSchema.options.map((o) => o.shape.kind.value).sort();
  assert.deepEqual(kinds, ["cell", "column", "recurrence", "resourceCalendar", "row", "rowDelete", "scenario"]);
});

test("the vendored schema carries its own version", () => {
  assert.match(SHEET_SCHEMA_VERSION, /^\d+\.\d+\.\d+$/);
});
