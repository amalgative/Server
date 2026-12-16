/**
 * §13.1's comments in the room — `amalgative_manage` D18.
 *
 * Adversarial for `sheetRoom.test.ts`'s reason: a comment is a second path to the
 * same disclosure a cell is. **A comment op says a conversation is happening on a
 * row**, and §14.2 withholds row *existence* itself — so most of what follows is not
 * "does it work" but "can a reader learn about a row they were not granted".
 *
 * ⚠ The two facts these tests circle are the ones the room cannot recover from its
 * own LWW collection: a comment's ROW and its AUTHOR. D18 gives `post` and `edit`
 * the same entity, so the first edit replaces the post — and with it the only copy
 * of both. `commentRow` / `commentAuthor` exist for that, and if they ever stop
 * being populated these tests are what says so.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, DEFAULT_ROOM_CONFIG } from "../src/room.ts";
import { makeGrant, some, ALL } from "@amalgative/protocol";
import type { CommentOp, Grant, ServerMsg } from "@amalgative/protocol";

function room(): Room {
  return new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
}

function conn(id: string) {
  const sent: ServerMsg[] = [];
  return { id, send: (m: ServerMsg) => void sent.push(m), close: () => {}, sent };
}

const presence = { name: "n", color: "#fff" };
const editorAll = (): Grant => makeGrant({ role: "editor", rows: ALL, columns: ALL });
const editorRows = (ids: string[]): Grant =>
  makeGrant({ role: "editor", rows: some(ids), columns: ALL });

const post = (id: string, rowId: string | null, author = "ann", ts = 1): CommentOp => ({
  kind: "post",
  commentId: id,
  stamp: { ts, author },
  rowId,
  parentId: null,
  author,
  at: 1,
  body: "is this the right pour?",
});
const edit = (id: string, author = "ann", ts = 2): CommentOp => ({
  kind: "edit",
  commentId: id,
  stamp: { ts, author },
  body: "revised",
  editedAt: 2,
});
const del = (id: string, author = "ann", ts = 3): CommentOp => ({
  kind: "delete",
  commentId: id,
  stamp: { ts, author },
  at: 3,
});
const reactOp = (id: string, actor: string, emoji = "👍", ts = 2): CommentOp => ({
  kind: "react",
  commentId: id,
  stamp: { ts, author: actor },
  emoji,
  actor,
  on: true,
});

test("a comment op from an editor is accepted and stored", () => {
  const r = room();
  const { accepted, refused } = r.applyCommentOps("A", [post("c1", "r1")], editorAll());
  assert.equal(accepted.length, 1);
  assert.deepEqual(refused, []);
});

test("⚠ a viewer cannot post — the role gate", () => {
  const r = room();
  const grant = makeGrant({ role: "viewer", rows: ALL, columns: ALL });
  const { accepted, refused } = r.applyCommentOps("A", [post("c1", "r1")], grant);
  assert.deepEqual(accepted, []);
  assert.equal(refused[0]?.reason, "role");
});

test("⚠⚠ a comment on a row the author cannot SEE is refused", () => {
  // Otherwise a narrowed subcontractor posts onto a row they were never shown, and
  // the post itself proves the row exists.
  const r = room();
  const { accepted, refused } = r.applyCommentOps("A", [post("c1", "r9")], editorRows(["r1"]));
  assert.deepEqual(accepted, []);
  assert.equal(refused[0]?.reason, "row");
  // The control: the same op on a granted row goes through, or the assertion above
  // would pass against a room that refuses everything.
  const ok = r.applyCommentOps("A", [post("c2", "r1")], editorRows(["r1"]));
  assert.equal(ok.accepted.length, 1, "the control failed");
});

test("⚠⚠ EDIT-OWN is enforced by the SERVER, using the author from the post", () => {
  // §13.1's "edit, delete-own". Manage checks it too, and invariant 6 says a
  // client-side check is not a permission — this is the enforcement.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());

  const bob = r.applyCommentOps("B", [edit("c1", "bob")], editorAll());
  assert.deepEqual(bob.accepted, [], "bob edited ann's comment");
  assert.equal(bob.refused[0]?.reason, "not-author");

  const ann = r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  assert.equal(ann.accepted.length, 1, "the author could not edit their own comment");
});

test("⚠⚠ ownership survives an EDIT — the post it was read from has been replaced", () => {
  // D18 gives post and edit the SAME entity, so the edit overwrites the stored post
  // and with it the author and the row. If `commentAuthor` were read back out of the
  // collection instead of held aside, THIS is where it would start failing open.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());

  const bob = r.applyCommentOps("B", [del("c1", "bob")], editorAll());
  assert.deepEqual(bob.accepted, [], "after an edit, anybody could delete the comment");
  assert.equal(bob.refused[0]?.reason, "not-author");
});

test("⚠ the ROW also survives an edit, so narrowing keeps working", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r9", "ann")], editorAll());
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());

  // A reader granted only r1 must still not see a react on the r9 comment.
  const b = conn("B");
  r.join(b, presence);
  r.setSheetGrant("B", editorRows(["r1"]));
  b.sent.length = 0;
  r.applyCommentOps("A", [reactOp("c1", "ann")], editorAll());
  assert.deepEqual(b.sent, [], "a reader learned about a comment on a row they cannot see");
});

test("⚠ REACT and RESOLVE are not own-only — that is the point of a reaction", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  const bob = r.applyCommentOps("B", [reactOp("c1", "bob")], editorAll());
  assert.equal(bob.accepted.length, 1, "bob could not react to ann's comment");
});

test("⚠⚠ an op naming an UNKNOWN comment is refused — it cannot be placed on a row", () => {
  // Fail closed. An op whose row cannot be determined cannot be permission-checked
  // or narrowed, and accepting an uncheckable write is how a comment lands on a row
  // its author was never allowed to see.
  const r = room();
  const { accepted, refused } = r.applyCommentOps("A", [edit("nope", "ann")], editorAll());
  assert.deepEqual(accepted, []);
  assert.equal(refused[0]?.reason, "unknown-comment");
});

test("⚠ a SHEET-LEVEL comment (null row) is allowed and reaches everyone", () => {
  const r = room();
  const b = conn("B");
  r.join(b, presence);
  r.setSheetGrant("B", editorRows(["r1"]));
  b.sent.length = 0;

  const { accepted } = r.applyCommentOps("A", [post("c1", null, "ann")], editorAll());
  assert.equal(accepted.length, 1);
  assert.equal(b.sent.length, 1, "the sheet thread did not reach a narrowed reader");
  assert.equal((b.sent[0] as { t: string }).t, "commentOp");
});

test("⚠⚠ a broadcast is NARROWED per reader, and an empty one is not sent at all", () => {
  // An empty frame would still say "something happened somewhere you cannot see".
  const r = room();
  const b = conn("B");
  r.join(b, presence);
  r.setSheetGrant("B", editorRows(["r1"]));

  b.sent.length = 0;
  r.applyCommentOps("A", [post("c9", "r9", "ann")], editorAll());
  assert.deepEqual(b.sent, [], "a comment on an invisible row was fanned out");

  b.sent.length = 0;
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  assert.equal(b.sent.length, 1, "a comment on a VISIBLE row was withheld — the control");
});

test("⚠ hydration on join is narrowed too", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann"), post("c9", "r9", "ann")], editorAll());
  const b = conn("B");
  r.join(b, presence);
  r.setSheetGrant("B", editorRows(["r1"]));

  const mine = r.commentStateFor("B");
  assert.deepEqual(mine.map((o) => o.commentId), ["c1"], "hydration leaked an invisible comment");
  // The control: an unrestricted reader gets both.
  const c = conn("C");
  r.join(c, presence);
  r.setSheetGrant("C", editorAll());
  assert.equal(r.commentStateFor("C").length, 2);
});

test("⚠ a REFUSED op does not drag the room's Lamport clock forward", () => {
  // Otherwise an unauthorised client sets a huge `ts` and makes everyone else's next
  // write lose — the reason `applySheetOps` observes only accepted ops.
  const r = room();
  const viewer = makeGrant({ role: "viewer", rows: ALL, columns: ALL });
  r.applyCommentOps("A", [post("c1", "r1", "ann", 999_999)], viewer);

  // A subsequent legitimate write at a small ts must still win its entity.
  const { accepted } = r.applyCommentOps("B", [post("c1", "r1", "bob", 2)], editorAll());
  assert.equal(accepted.length, 1, "the refused op advanced the clock and blocked a real write");
});

test("⚠ reactions by two people do not overwrite each other, end to end", () => {
  // D18's whole claim, exercised through the room rather than the key function.
  const r = room();
  // ⚠ The reader must be a JOINED member with a grant. An unknown client resolves to
  // DENY_ALL and `commentStateFor` correctly returns nothing — which looked like the
  // reactions had been lost the first time this was written.
  const reader = conn("R");
  r.join(reader, presence);
  r.setSheetGrant("R", editorAll());

  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  const one = r.applyCommentOps("A", [reactOp("c1", "ann", "👍")], editorAll());
  const two = r.applyCommentOps("B", [reactOp("c1", "bob", "🎉")], editorAll());
  assert.equal(one.accepted.length, 1);
  assert.equal(two.accepted.length, 1, "the second reaction was swallowed");
  assert.equal(
    r.commentStateFor("R").filter((o) => o.kind === "react").length,
    2,
    "one reaction overwrote the other",
  );
});

// ---------------------------------------------------------------------------
// Surviving a RESTART — the defect found by mutation testing on 2026-07-31
//
// ⚠⚠ Two separate holes, and fixing only one is worse than fixing neither: the
// comment collection was in NO persisted snapshot, and the row/author maps
// cannot be rebuilt from it because D18 lets an `edit` replace the post.
// ---------------------------------------------------------------------------

/** Persist a room and bring a fresh one up from the bytes, as a real restart does. */
function restart(r: Room): Room {
  // ⚠ Through JSON, not by handing the object over: `SqliteStore` stringifies the
  // snapshot, and a `Map` or a `Set` that survived an in-process handover would
  // vanish in the real one.
  const bytes = JSON.stringify(r.persistedSnapshot());
  const fresh = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  fresh.hydrate(JSON.parse(bytes));
  return fresh;
}

function readerOn(r: Room, grant: Grant) {
  const c = conn("R");
  r.join(c, presence);
  r.setSheetGrant("R", grant);
  return c;
}

test("⚠⚠ comments survive a restart at all — they were in no snapshot", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  const fresh = restart(r);
  readerOn(fresh, editorAll());
  assert.equal(fresh.commentStateFor("R").length, 1, "the whole comment was lost, not just its row");
});

test("⚠⚠ an EDITED comment keeps its row across a restart — the unrebuildable fact", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  // The edit REPLACES the post on the same LWW entity, so after this the collection
  // no longer holds the row or the author anywhere.
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  assert.equal(r.commentStateFor("R" /* unjoined */).length, 0, "control: an unknown client sees nothing");

  const fresh = restart(r);
  // A reader granted ONLY r1 must still receive it — which needs the row.
  readerOn(fresh, editorRows(["r1"]));
  const seen = fresh.commentStateFor("R");
  assert.ok(seen.length > 0, "narrowing fell back to `undefined` and withheld a comment it should have shown");
  // ⚠ The POST comes first and the edit follows — a client that has never seen this
  // comment can place the first and then apply the second.
  assert.equal(seen[0]!.kind, "post", "a joiner cannot place an op that is not a post");
  assert.ok(seen.some((o) => o.kind === "edit"), "the current body arrives with it");
});

test("⚠⚠ edit-own is still enforceable after a restart — the author survives too", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  const fresh = restart(r);

  // Somebody else must still be refused...
  const theft = fresh.applyCommentOps("B", [edit("c1", "bob", 9)], editorAll());
  assert.deepEqual(theft.accepted, []);
  assert.equal(theft.refused[0]!.reason, "not-author");
  // ...and the real author must still be allowed. Before the fix BOTH were refused
  // as `unknown-comment`, which is safe and useless.
  const own = fresh.applyCommentOps("A", [edit("c1", "ann", 10)], editorAll());
  assert.equal(own.accepted.length, 1, "the owner was locked out of their own comment");
});

test("⚠ a restarted room keeps narrowing — a comment on an ungranted row stays hidden", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann"), post("c2", "r2", "ann", 2)], editorAll());
  r.applyCommentOps("A", [edit("c2", "ann", 5)], editorAll());
  const fresh = restart(r);
  readerOn(fresh, editorRows(["r1"]));
  const seen = fresh.commentStateFor("R");
  assert.deepEqual(seen.map((o) => o.commentId), ["c1"], "restoring the row map must not restore it to everybody");
});

/**
 * ⚠⚠ **The STAMPS come back, not merely the ops** — and the distinguishing signal is
 * the room's own rule that **a loss is not a refusal**.
 *
 * A stale edit after a restart must be accepted-by-nobody and refused-by-nobody: it
 * passed every gate and then simply lost its race. Before comments were persisted the
 * same op came back as `unknown-comment`, which is also "not accepted" — so asserting
 * only on `accepted` would have passed either way and proved nothing. Checking that
 * `refused` is EMPTY is what separates "the room knows this comment and its stamp"
 * from "the room has never heard of it".
 *
 * ⚠ It does not assert anything about the room's own Lamport clock, deliberately:
 * `this.lamport` is write-only in `Room` — observed in five places and never read or
 * minted from — so there is nothing observable to check. The hydration still observes
 * the restored stamps, mirroring what the sheet's hydration does, but no test should
 * pretend that has an effect today.
 */
test("⚠⚠ a restored comment keeps its LWW stamp — a stale edit LOSES rather than being unknown", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann", 50)], editorAll());
  const fresh = restart(r);
  const stale = fresh.applyCommentOps("A", [edit("c1", "ann", 10)], editorAll());
  assert.deepEqual(stale.accepted, [], "an older stamp must not overwrite the restored state");
  assert.deepEqual(stale.refused, [], "a loss is not a refusal — a refusal here means the stamp was lost with the room");
});

test("⚠ a snapshot with no comment record at all still loads, and recovers what it can", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  const old = r.persistedSnapshot();
  // The shape from before any durable record existed: ops present, nothing else.
  const legacy = JSON.parse(JSON.stringify(old)) as ReturnType<Room["persistedSnapshot"]>;
  legacy.comments = { ops: legacy.comments!.ops, posts: [] };
  const fresh = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  fresh.hydrate(legacy);
  readerOn(fresh, editorRows(["r1"]));
  assert.equal(
    fresh.commentStateFor("R").length,
    1,
    "an unedited comment's post is still in the ops and must be recovered from there",
  );
});

test("⚠ the DEPRECATED `identities` record still restores narrowing and edit-own", () => {
  // The shape that shipped for a few hours on 2026-07-31, before `posts` widened it.
  // It cannot carry a post, so such a room cannot hydrate a JOINER — but it must
  // still place the comment on its row and know who owns it, which is what stops the
  // restart defect. Read and never written.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  const snap = JSON.parse(JSON.stringify(r.persistedSnapshot())) as ReturnType<Room["persistedSnapshot"]>;
  // Drop the posts and the post op, leaving only the old record.
  snap.comments = {
    ops: snap.comments!.ops.filter((o) => o.kind !== "post"),
    posts: [],
    identities: [{ commentId: "c1", rowId: "r1", author: "ann" }],
  };
  const fresh = new Room("project:p1", { ...DEFAULT_ROOM_CONFIG, now: () => 1000 });
  fresh.hydrate(snap);

  // Edit-own still enforceable...
  assert.equal(fresh.applyCommentOps("B", [edit("c1", "bob", 9)], editorAll()).refused[0]!.reason, "not-author");
  assert.equal(fresh.applyCommentOps("A", [edit("c1", "ann", 10)], editorAll()).accepted.length, 1);
  // ...and narrowing still works, so it is not withheld from a reader of that row.
  readerOn(fresh, editorRows(["r1"]));
  assert.ok(fresh.commentStateFor("R").length >= 1, "the comment was withheld from a reader of its own row");
});

test("⚠ a doc room's snapshot gains no comments key it never had", () => {
  const r = room();
  assert.equal(r.persistedSnapshot().comments, undefined);
});

test("⚠⚠ `snapshot()` never carries comments — a welcome would hand out every row's", () => {
  // The security half of the persistence change, and the trap `persistedSnapshot`'s
  // header already describes for sheet state: `snapshot()` is what `join` puts in a
  // `welcome`, and this list is UNNARROWED. Leaking it would give every joiner every
  // comment in the room, including those on rows invariant 6 withholds — a
  // row-existence disclosure, which §14.2 treats as the worst kind.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  // The control: they really are in the room, and in the PERSISTED snapshot.
  assert.equal(r.persistedSnapshot().comments?.ops.length, 1);
  assert.equal(r.snapshot().comments, undefined, "the welcome snapshot must stay the safe one");

  const joiner = conn("J");
  const welcome = r.join(joiner, presence);
  assert.equal(
    welcome.kind === "welcome" && welcome.snapshot.comments,
    undefined,
    "a joiner was handed the room's whole comment set",
  );
});

// ---------------------------------------------------------------------------
// Hydrating a JOINER — `commentStateFor` had no caller until 2026-07-31
// ---------------------------------------------------------------------------

test("⚠⚠ a joiner is sent a POST first, so an edited comment is placeable", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  readerOn(r, editorAll());
  const seen = r.commentStateFor("R");
  const first = seen[0]!;
  assert.equal(first.kind, "post");
  // Everything a client needs to render a comment it has never seen.
  assert.equal(first.kind === "post" && first.rowId, "r1");
  assert.equal(first.kind === "post" && first.author, "ann");
  assert.equal(first.kind === "post" && first.at, 1);
});

test("⚠⚠ the post's ORIGINAL body is REDACTED once it has been edited", () => {
  // The stored post keeps the first text forever. Shipping it to somebody who never
  // saw it hands out a superseded version of what was written; the `edit` that
  // follows in the same batch carries the current one.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  const original = "is this the right pour?";
  assert.equal(r.commentStateFor("R") .length, 0, "control: an unjoined client sees nothing");
  r.applyCommentOps("A", [edit("c1", "ann")], editorAll());
  readerOn(r, editorAll());

  const seen = r.commentStateFor("R");
  const posted = seen.find((o) => o.kind === "post")!;
  assert.equal(posted.kind === "post" && posted.body, "", "the superseded body was sent");
  assert.equal(
    JSON.stringify(seen).includes(original),
    false,
    "the original text reached a reader who never saw it",
  );
  // ...and the CURRENT body does arrive, or hydration would show an empty comment.
  assert.ok(seen.some((o) => o.kind === "edit" && o.body === "revised"));
});

test("⚠⚠ a DELETED comment's body is never handed to a joiner", () => {
  // §13.1 tombstones: the body goes and the comment stays. A hydration path that
  // re-issued the stored post would undo that for every person who joins later.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  r.applyCommentOps("A", [del("c1", "ann")], editorAll());
  readerOn(r, editorAll());

  const seen = r.commentStateFor("R");
  assert.equal(
    JSON.stringify(seen).includes("is this the right pour?"),
    false,
    "a deleted comment's words were handed out",
  );
  assert.ok(seen.some((o) => o.kind === "delete"), "and the tombstone itself still arrives");
});

test("⚠ an UNEDITED comment's post is sent once, not twice", () => {
  // When nothing has superseded it, the stored post IS the winning op. Emitting both
  // copies would make the client's LWW compare an op with itself.
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann")], editorAll());
  readerOn(r, editorAll());
  const seen = r.commentStateFor("R");
  assert.equal(seen.filter((o) => o.kind === "post").length, 1);
  assert.equal(seen[0]!.kind === "post" && seen[0]!.body, "is this the right pour?", "and it keeps its body");
});

test("⚠⚠ hydration is NARROWED — a joiner is not sent comments on rows they cannot see", () => {
  const r = room();
  r.applyCommentOps("A", [post("c1", "r1", "ann"), post("c9", "r9", "ann", 2)], editorAll());
  r.applyCommentOps("A", [edit("c9", "ann", 5)], editorAll());
  readerOn(r, editorRows(["r1"]));

  const seen = r.commentStateFor("R");
  assert.deepEqual([...new Set(seen.map((o) => o.commentId))], ["c1"], "a comment on an invisible row was hydrated");
  // The control: a reader of BOTH rows gets both, or the assertion above would pass
  // against a room that hydrates nothing.
  const all = conn("R2");
  r.join(all, presence);
  r.setSheetGrant("R2", editorAll());
  assert.deepEqual([...new Set(r.commentStateFor("R2").map((o) => o.commentId))].sort(), ["c1", "c9"]);
});

// ---------------------------------------------------------------------------
// A shared scenario's conversation (Sequence 0.6.6) — `scenario:<id>[:<task>]` in `rowId`
// ---------------------------------------------------------------------------

/** Every row, SOME columns — the reader the row axis alone let through: `rows: ALL` allows any key. */
const colsNarrow = (): Grant => makeGrant({ role: "editor", rows: ALL, columns: some(["name"]), editableColumns: ["name"] });

test("⚠⚠ a scenario thread is not fanned out to a COLUMN-narrowed reader with every row — live, or on join", () => {
  const r = room();
  const narrow = conn("N");
  const mate = conn("M");
  r.join(narrow, presence);
  r.join(mate, presence);
  r.setSheetGrant("N", colsNarrow());
  r.setSheetGrant("M", editorAll());

  r.applyCommentOps(
    "A",
    [post("c_scn", "scenario:scn_1", "ann"), post("c_task", "scenario:scn_1:r1", "ann", 2), post("c_row", "r1", "ann", 3)],
    editorAll(),
  );
  r.applyCommentOps("A", [edit("c_scn", "ann", 4), reactOp("c_task", "bob", "👍", 5)], editorAll());

  const live = (c: ReturnType<typeof conn>) =>
    (c.sent.filter((m) => m.t === "commentOp") as Extract<ServerMsg, { t: "commentOp" }>[]).flatMap((m) => m.ops);
  // The edit and the react carry no row: they are placed by the room's record of the post.
  assert.deepEqual([...new Set(live(narrow).map((o) => o.commentId))], ["c_row"], "a scenario thread was fanned out");
  assert.deepEqual(
    [...new Set(r.commentStateFor("N").map((o) => o.commentId))],
    ["c_row"],
    "a scenario thread was hydrated for a column-narrowed joiner",
  );
  // The control: the full member beside them gets all three, both ways.
  assert.deepEqual([...new Set(live(mate).map((o) => o.commentId))].sort(), ["c_row", "c_scn", "c_task"]);
  assert.deepEqual([...new Set(r.commentStateFor("M").map((o) => o.commentId))].sort(), ["c_row", "c_scn", "c_task"]);
});

test("⚠⚠ a column-narrowed reader may not post into, react on or resolve a scenario thread — `row`", () => {
  const r = room();
  r.applyCommentOps("A", [post("c_scn", "scenario:scn_1", "ann")], editorAll());
  const { accepted, refused } = r.applyCommentOps(
    "N",
    [
      post("c_mine", "scenario:scn_1", "nat", 2),
      post("c_mine2", "scenario:scn_1:r1", "nat", 3),
      reactOp("c_scn", "nat", "👍", 4),
      { kind: "resolve", commentId: "c_scn", stamp: { ts: 5, author: "nat" }, resolved: true, at: 5, by: "nat" },
    ],
    colsNarrow(),
  );
  assert.deepEqual(accepted, []);
  assert.deepEqual(refused.map((x) => x.reason), ["row", "row", "row", "row"]);
  // The control: the same reader posts on a row they see, and the full member posts on the thread.
  assert.equal(r.applyCommentOps("N", [post("c_ok", "r1", "nat", 6)], colsNarrow()).accepted.length, 1);
  assert.equal(r.applyCommentOps("A", [post("c_ok2", "scenario:scn_1", "ann", 7)], editorAll()).accepted.length, 1);
});
