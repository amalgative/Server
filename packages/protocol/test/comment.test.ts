/**
 * The SEVENTH vendored schema — `amalgative_manage` D18.
 *
 * ⚠ These pin the ENTITY KEYS, because the keys are the decision. D18's claim is
 * that the right granularity removes the need for any set CRDT; widen a key and
 * concurrent actions start eating each other with nothing else noticing.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { siblingPath } from "./siblingRepo.ts";
import {
  CommentOpSchema,
  commentEntityKey,
  commentOpRowId,
  COMMENT_SCHEMA_MAJOR,
  COMMENT_SCHEMA_VERSION,
  type CommentOp,
} from "../src/comment.ts";

const stamp = (author: string, ts = 1) => ({ ts, author });
const parse = (o: Record<string, unknown>): CommentOp => CommentOpSchema.parse(o);
const react = (emoji: string, actor: string, on = true) =>
  parse({ kind: "react", commentId: "cmt_1", stamp: stamp(actor), emoji, actor, on });

test("each of D18's five ops parses, and an unknown kind does not", () => {
  assert.ok(parse({ kind: "post", commentId: "c", stamp: stamp("a"), rowId: "r", author: "a", at: 1, body: "hi" }));
  assert.ok(parse({ kind: "edit", commentId: "c", stamp: stamp("a"), body: "hi", editedAt: 2 }));
  assert.ok(parse({ kind: "resolve", commentId: "c", stamp: stamp("a"), resolved: true, at: 2, by: "a" }));
  assert.ok(parse({ kind: "react", commentId: "c", stamp: stamp("a"), emoji: "👍", actor: "a", on: true }));
  assert.ok(parse({ kind: "delete", commentId: "c", stamp: stamp("a"), at: 3 }));
  assert.equal(CommentOpSchema.safeParse({ kind: "nope", commentId: "c", stamp: stamp("a") }).success, false);
});

test("⚠ the BODY is passed through, whatever it is", () => {
  // The server must never care. If this ever fails because somebody constrained the
  // body, the passthrough discipline has been broken.
  const weird = "``` <script> ✓ \n\n ";
  const op = parse({ kind: "post", commentId: "c", stamp: stamp("a"), rowId: "r", author: "a", at: 1, body: weird });
  assert.equal(op.kind === "post" && op.body, weird);
});

test("⚠ a sheet-level comment keeps a null rowId — it is a real value, not 'unset'", () => {
  const op = parse({ kind: "post", commentId: "c", stamp: stamp("a"), rowId: null, author: "a", at: 1, body: "x" });
  assert.equal(commentOpRowId(op), null);
});

test("⚠⚠ reactions by different people, or with different emoji, are different entities", () => {
  assert.notDeepEqual(commentEntityKey("s1", react("👍", "ann")), commentEntityKey("s1", react("🎉", "ann")));
  assert.notDeepEqual(commentEntityKey("s1", react("👍", "ann")), commentEntityKey("s1", react("👍", "bob")));
  // ...and one person toggling one emoji IS one entity — the case LWW is good at.
  assert.deepEqual(commentEntityKey("s1", react("👍", "ann", true)), commentEntityKey("s1", react("👍", "ann", false)));
});

test("⚠ resolve / delete / body are separate entities, so they cannot clobber each other", () => {
  const body = commentEntityKey("s1", parse({ kind: "edit", commentId: "c", stamp: stamp("a"), body: "x", editedAt: 1 }));
  const res = commentEntityKey("s1", parse({ kind: "resolve", commentId: "c", stamp: stamp("b"), resolved: true, at: 1, by: "b" }));
  const del = commentEntityKey("s1", parse({ kind: "delete", commentId: "c", stamp: stamp("a"), at: 2 }));
  assert.notDeepEqual(body, res);
  assert.notDeepEqual(body, del);
  assert.notDeepEqual(res, del);
});

test("⚠⚠ the exact key SPELLINGS are pinned — they are duplicated across the seam", () => {
  // Not merely distinct: byte-identical to Manage's `commentEntityKey`. Diverge and
  // the same reaction is two entities across the boundary, so a toggle that should
  // have raced applies twice.
  assert.deepEqual(commentEntityKey("s1", react("👍", "ann")), { scope: "s1", id: "cmt_1:reaction:👍:ann" });
  assert.deepEqual(
    commentEntityKey("s1", parse({ kind: "delete", commentId: "cmt_1", stamp: stamp("a"), at: 1 })),
    { scope: "s1", id: "cmt_1:deleted" },
  );
  assert.deepEqual(
    commentEntityKey("s1", parse({ kind: "resolve", commentId: "cmt_1", stamp: stamp("a"), resolved: true, at: 1, by: "a" })),
    { scope: "s1", id: "cmt_1:resolved" },
  );
});

test("⚠⚠ narrowing cannot decide a row from a non-post op — it must FAIL CLOSED", () => {
  // Only `post` carries a row. §14.2 withholds row EXISTENCE, so an op whose row
  // cannot be determined must be withheld rather than allowed — `undefined` is the
  // signal, and a caller that treated it as "no row, therefore sheet-level" would
  // leak that a hidden row had activity on it.
  const edit = parse({ kind: "edit", commentId: "c", stamp: stamp("a"), body: "x", editedAt: 1 });
  assert.equal(commentOpRowId(edit), undefined);
  assert.notEqual(commentOpRowId(edit), null, "undefined must not be confused with the sheet thread");
});

/**
 * ⚠ **The real drift check.** Every other guard on this coupling is a comment asking
 * someone to be careful. This one reads Manage's copy and compares the key spellings
 * that must match.
 *
 * It SKIPS when the sibling checkout is not there, so CI and a bare clone stay green
 * — the drift it is guarding against happens on a developer's machine, where both
 * repos are present, which is exactly where it runs.
 */
test("⚠ `commentEntityKey` has not drifted from Manage's copy", (t) => {
  const source = siblingPath("amalgative_sequence/src/model/commentWire.ts");
  let manage: string;
  try {
    manage = readFileSync(source, "utf8");
  } catch {
    t.skip(`Manage checkout not present at ${source}`);
    return;
  }
  for (const spelling of [
    "`${op.commentId}:resolved`",
    "`${op.commentId}:reaction:${op.emoji}:${op.actor}`",
    "`${op.commentId}:deleted`",
  ]) {
    assert.ok(manage.includes(spelling), `Manage no longer spells the key ${spelling}`);
  }
  assert.ok(
    manage.includes(`COMMENT_WIRE_SCHEMA_VERSION = "${COMMENT_SCHEMA_VERSION}"`),
    `Manage's COMMENT_WIRE_SCHEMA_VERSION no longer matches this repo's ${COMMENT_SCHEMA_VERSION}`,
  );
  assert.equal(COMMENT_SCHEMA_MAJOR, 1);
});
