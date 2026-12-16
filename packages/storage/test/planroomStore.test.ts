/**
 * The Plan Room store — `docs/PLANROOM.md` §2.1, §6, §9 step 3.
 *
 * ⚠⚠ **Every case runs against BOTH backends**, SQLite and memory, and one compares them —
 * Huddle's rule: a memory store that answered differently would make the service tests
 * green about a server nobody runs.
 *
 * The gate for this step: **a blob a Plan Room version names survives purging the Huddle
 * that shared it** — the one reference count across both features. The rest are the ways
 * a store goes wrong quietly: a check-in overtaking a broken lock, a folder move that
 * drags a sibling with a similar name, retention taking a version something still points
 * at, a delete that reaches into another Plan Room.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomSnapshot } from "@amalgative/protocol";
import { planroomControlRoom, planroomFileRoom } from "@amalgative/protocol";
import {
  MemoryStore,
  SqliteStore,
  hasPlanroomStore,
  markupSetBlobKey,
  pdfBlobKey,
  type HuddleCapableStore,
  type PlanroomCapableStore,
  type PlanroomRecord,
} from "@amalgative/storage";

const T = 1_800_000_000_000;
const DAY = 86_400_000;
const P1 = "pr-aaaaaaaaaaaaaaaa";
const P2 = "pr-aaaaaaaaaaaaaaab";
const H1 = "h-aaaaaaaaaaaaaaaa";
const FA = "f-aaaaaaaaaaaa";
const FB = "f-bbbbbbbbbbbb";
const HASH = (c: string) => c.repeat(64);
const PDF = (n: number) => new Uint8Array([37, 80, 68, 70, n]);

type Store = PlanroomCapableStore & HuddleCapableStore;

const planroom = (id: string, over: Partial<PlanroomRecord> = {}): PlanroomRecord => ({
  id, title: `Tower ${id}`, host: "ann@x", hostKeyHash: "hk", mode: "invite", openRole: "markup", codeHash: `ch-${id}`,
  codeLookup: `cl-${id}`, state: "open", lockMode: "drawing", retentionDays: null, staleDays: 7, createdAt: T, updatedAt: T, ...over,
});
const snap = (room: string): RoomSnapshot => ({ room, markups: {}, layers: {}, pages: {}, clock: 1 });

function backends(): { name: string; make: () => { store: Store; done: () => void } }[] {
  return [
    { name: "memory", make: () => ({ store: new MemoryStore(), done: () => {} }) },
    {
      name: "sqlite",
      make: () => {
        const dir = mkdtempSync(join(tmpdir(), "amed-planroom-"));
        const store = new SqliteStore(join(dir, "store.db"));
        return { store, done: () => { void store.close(); rmSync(dir, { recursive: true, force: true }); } };
      },
    },
  ];
}

async function addFile(s: Store, planroomId: string, fileId: string, hash: string, folder = "/", name = `${fileId}.pdf`, at = T) {
  const r = await s.addFile({ planroomId, fileId, folder, name, addedBy: "ann@x", addedAt: at, pdfHash: hash, bytes: 5 }, PDF(1));
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** Check a file out and in with new bytes, making a new version at `at`. */
async function newVersion(s: Store, planroomId: string, fileId: string, hash: string, at: number) {
  assert.equal((await s.checkout(planroomId, fileId, { holder: "sam@x", since: at, mode: "drawing" })).ok, true);
  const r = await s.checkin(planroomId, fileId, "sam@x", { pdfHash: hash, bytes: 5, at }, PDF(2));
  assert.equal(r.ok, true);
}

for (const b of backends()) {
  test(`[${b.name}] the store IS Plan Room capable`, () => {
    const { store, done } = b.make();
    try { assert.equal(hasPlanroomStore(store), true); } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠⚠ THE GATE: a PDF a Plan Room version names survives purging a Huddle that shared it — and the reverse`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("a"));
      /* A Huddle over the SAME bytes — what starting a Huddle from the Plan Room produces. */
      await s.createHuddle({ id: H1, title: "Review", host: "ann@x", hostKeyHash: "hk", mode: "open", openRole: "markup", codeHash: "c", codeLookup: "l", state: "finished", round: 1, retentionDays: 1, purgeAt: T, createdAt: T, updatedAt: T });
      assert.equal((await s.addHuddleDocument({ huddleId: H1, docId: "d1", name: "a.pdf", pdfHash: HASH("a"), bytes: 5, status: "open", addedBy: "ann@x", addedAt: T }, PDF(1))).ok, false, "control: a finished Huddle takes no documents");
      await s.putHuddleDocument({ huddleId: H1, docId: "d1", name: "a.pdf", pdfHash: HASH("a"), bytes: 5, status: "open", position: 0, addedBy: "ann@x", addedAt: T });
      assert.equal(await s.pdfReferences(HASH("a")), 2, "the control — one Huddle document and one Plan Room version");

      const released = await s.purgeHuddle(H1, { at: T + 1, by: "retention" });
      assert.deepEqual(released, [], "⚠⚠ purging the Huddle released a PDF the Plan Room still names");
      assert.notEqual(await s.getBlob(pdfBlobKey(HASH("a"))), null, "⚠⚠ the Plan Room's drawing was deleted by a Huddle purge");

      /* And the Plan Room's own delete releases it once nothing else names it. */
      const del = await s.deleteFile(P1, FA);
      assert.deepEqual(del, { ok: true, released: [pdfBlobKey(HASH("a"))] });
      assert.equal(await s.getBlob(pdfBlobKey(HASH("a"))), null);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠ the reverse: deleting a Plan Room keeps a PDF a live Huddle still reviews`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("a"));
      await s.createHuddle({ id: H1, title: "Review", host: "ann@x", hostKeyHash: "hk", mode: "open", openRole: "markup", codeHash: "c", codeLookup: "l", state: "open", round: 1, retentionDays: 1, createdAt: T, updatedAt: T });
      await s.putHuddleDocument({ huddleId: H1, docId: "d1", name: "a.pdf", pdfHash: HASH("a"), bytes: 5, status: "open", position: 0, addedBy: "ann@x", addedAt: T });
      assert.deepEqual(await s.deletePlanroom(P1, T + 1, "ann@x"), []);
      assert.notEqual(await s.getBlob(pdfBlobKey(HASH("a"))), null, "⚠⚠ deleting the Plan Room took a PDF a live Huddle is reviewing");
    } finally { done(); }
  });

  test(`[${b.name}] folders: a parent is needed, a move carries the subtree and its files, /A never drags /AB`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      assert.deepEqual(await s.createFolder(P1, "/A/B", "ann@x", T), { ok: false, reason: "no-parent" });
      for (const p of ["/A", "/A/B", "/AB", "/C"]) assert.deepEqual(await s.createFolder(P1, p, "ann@x", T), { ok: true });
      assert.deepEqual(await s.createFolder(P1, "/A", "ann@x", T), { ok: false, reason: "exists" });
      await addFile(s, P1, FA, HASH("a"), "/A/B");
      await addFile(s, P1, FB, HASH("b"), "/AB");
      assert.deepEqual(await s.moveFolder(P1, "/A", "/A/B/X"), { ok: false, reason: "into-itself" });
      assert.deepEqual(await s.moveFolder(P1, "/A", "/C"), { ok: false, reason: "exists" });
      assert.deepEqual(await s.moveFolder(P1, "/A", "/C/A2"), { ok: true });
      assert.deepEqual(await s.listFolders(P1), ["/", "/AB", "/C", "/C/A2", "/C/A2/B"]);
      assert.equal((await s.getFile(P1, FA))!.folder, "/C/A2/B", "the file did not move with its folder");
      assert.equal((await s.getFile(P1, FB))!.folder, "/AB", "⚠ a folder whose name merely STARTS the same was dragged along");
      assert.deepEqual(await s.deleteFolder(P1, "/C/A2"), { ok: false, reason: "not-empty" });
      assert.deepEqual(await s.deleteFolder(P1, "/C/A2/B"), { ok: false, reason: "not-empty" });
      assert.deepEqual(await s.deleteFolder(P1, "/"), { ok: false, reason: "missing" });
      assert.deepEqual(await s.deleteFolder(P1, "/C"), { ok: false, reason: "not-empty" });
      assert.equal((await s.deleteFile(P1, FA)).ok, true);
      assert.deepEqual(await s.deleteFolder(P1, "/C/A2/B"), { ok: true });
    } finally { done(); }
  });

  test(`[${b.name}] names are unique per folder, case-insensitively; the same name elsewhere is fine`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await s.createFolder(P1, "/X", "ann@x", T);
      await addFile(s, P1, FA, HASH("a"), "/", "A-201.pdf");
      const dup = await s.addFile({ planroomId: P1, fileId: FB, folder: "/", name: "a-201.PDF", addedBy: "ann@x", addedAt: T, pdfHash: HASH("b"), bytes: 5 }, PDF(1));
      assert.deepEqual(dup, { ok: false, reason: "name-taken" });
      await addFile(s, P1, FB, HASH("b"), "/X", "A-201.pdf");
      assert.deepEqual(await s.patchFile(P1, FB, { folder: "/" }), { ok: false, reason: "name-taken" });
      assert.deepEqual(await s.patchFile(P1, FB, { folder: "/nope" }), { ok: false, reason: "no-folder" });
      const moved = await s.patchFile(P1, FB, { folder: "/", name: "A-202.pdf" });
      assert.equal(moved.ok && moved.file.position, 1, "a moved file goes after the files already there");
      /* Renaming to its own name in another case is not a collision with itself. */
      assert.equal((await s.patchFile(P1, FA, { name: "a-201.pdf" })).ok, true);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ check-out: one holder; only the holder checks in; a broken lock refuses the old holder's check-in`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("a"));
      assert.equal((await s.checkout(P1, FA, { holder: "sam@x", since: T, mode: "document", note: "revising" })).ok, true);
      const second = await s.checkout(P1, FA, { holder: "ann@x", since: T + 1, mode: "drawing" });
      assert.deepEqual(second, { ok: false, reason: "held", checkout: { holder: "sam@x", since: T, mode: "document", note: "revising" } }, "the refusal must NAME the holder");
      const wrong = await s.checkin(P1, FA, "ann@x", { pdfHash: HASH("b"), bytes: 5, at: T + 2 }, PDF(2));
      assert.equal(wrong.ok, false);
      assert.equal(!wrong.ok && wrong.reason, "not-holder");
      assert.deepEqual(await s.releaseCheckout(P1, FA, "ann@x"), { ok: false, reason: "not-holder", checkout: { holder: "sam@x", since: T, mode: "document", note: "revising" } });

      /* The host breaks it; Sam's check-in, arriving afterwards, must not overtake the break. */
      assert.equal((await s.releaseCheckout(P1, FA)).ok, true);
      const late = await s.checkin(P1, FA, "sam@x", { pdfHash: HASH("b"), bytes: 5, at: T + 3 }, PDF(2));
      assert.deepEqual(late, { ok: false, reason: "not-holder", checkout: null });
      assert.equal((await s.getFile(P1, FA))!.currentVersion, 1);

      /* A proper round trip makes v2 and releases the lock. */
      await s.checkout(P1, FA, { holder: "sam@x", since: T + 4, mode: "drawing" });
      const ok = await s.checkin(P1, FA, "sam@x", { pdfHash: HASH("b"), bytes: 5, at: T + 5, note: "rev per RFI 12" }, PDF(2));
      assert.equal(ok.ok && ok.version?.version, 2);
      const f = (await s.getFile(P1, FA))!;
      assert.equal(f.currentVersion, 2);
      assert.equal(f.checkout, undefined, "a check-in releases the lock");
      assert.deepEqual((await s.listVersions(P1, FA)).map((v) => [v.version, v.author, v.note ?? null]), [[2, "sam@x", "rev per RFI 12"], [1, "ann@x", null]]);
    } finally { done(); }
  });

  test(`[${b.name}] a check-in of the SAME bytes makes no version — a version means the drawing changed — and still releases`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("a"));
      await s.checkout(P1, FA, { holder: "sam@x", since: T, mode: "document" });
      const r = await s.checkin(P1, FA, "sam@x", { pdfHash: HASH("a"), bytes: 5, at: T + 1 }, PDF(1));
      assert.equal(r.ok && r.version, null);
      assert.equal((await s.getFile(P1, FA))!.checkout, undefined);
      assert.equal((await s.listVersions(P1, FA)).length, 1);
    } finally { done(); }
  });

  test(`[${b.name}] a checked-out file cannot be deleted; a deleted file takes its room, sets, shares and reviews — and nothing of another file`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("a"));
      await addFile(s, P1, FB, HASH("b"));
      for (const room of [planroomFileRoom(P1, FA), planroomFileRoom(P1, FB), planroomControlRoom(P1)]) await s.saveSnapshot(room, snap(room));
      await s.putShare({ linkId: "ps-1", planroomId: P1, fileId: FA, version: 1 });
      await s.addMarkupSet({ id: "ms-aaaaaaaaaaaa", planroomId: P1, fileId: FA, version: 1, name: "Huddle: x", huddleId: H1, round: 1, docId: "d", markups: 3, at: T }, new Uint8Array([123, 125]));
      await s.checkout(P1, FA, { holder: "sam@x", since: T, mode: "drawing" });
      const refused = await s.deleteFile(P1, FA);
      assert.equal(!refused.ok && refused.reason, "checked-out");
      await s.releaseCheckout(P1, FA);
      assert.equal((await s.deleteFile(P1, FA)).ok, true);
      assert.equal(await s.loadSnapshot(planroomFileRoom(P1, FA)), null, "the file's markup room survived it");
      assert.notEqual(await s.loadSnapshot(planroomFileRoom(P1, FB)), null, "⚠ another file's room went with it");
      assert.notEqual(await s.loadSnapshot(planroomControlRoom(P1)), null);
      assert.equal(await s.getShare("ps-1"), null);
      assert.deepEqual(await s.listMarkupSets(P1), []);
      assert.equal(await s.getBlob(markupSetBlobKey(P1, "ms-aaaaaaaaaaaa")), null, "the markup set's JSON was orphaned");
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ retention: removes only superseded, unpinned versions past N days — counted from when each was SUPERSEDED`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1, { retentionDays: 30 }));
      await addFile(s, P1, FA, HASH("1"), "/", "a.pdf", T);          // v1 at T
      await newVersion(s, P1, FA, HASH("2"), T + 10 * DAY);          // v2 at T+10d — v1 superseded then
      await newVersion(s, P1, FA, HASH("3"), T + 50 * DAY);          // v3 at T+50d — v2 superseded then
      await newVersion(s, P1, FA, HASH("4"), T + 60 * DAY);          // v4 current
      /* v2 is shared (live). */
      await s.putShare({ linkId: "ps-live", planroomId: P1, fileId: FA, version: 2 });
      const early = T + 80 * DAY - 1;
      const r = await s.applyRetention(P1, early);
      assert.deepEqual(r.removed, [{ fileId: FA, version: 1 }], "only v1: superseded 70 days ago; v2 is a millisecond short of its 30");
      assert.deepEqual(r.released, [pdfBlobKey(HASH("1"))]);
      const vs = await s.listVersions(P1, FA);
      assert.equal(vs.find((v) => v.version === 1)!.removedAt, early, "the ROW stays, marked — history keeps who and when");

      /* At T+80d v2 has been superseded 30 days (since T+50d) — due, but a LIVE share names it. */
      const due = T + 80 * DAY;
      assert.deepEqual((await s.applyRetention(P1, due)).removed, [], "⚠⚠ a version a LIVE share names was removed");
      /* Revoke the share and the same sweep takes it. v3, superseded at T+60d, is still inside its 30. */
      await s.revokeShare("ps-live", due);
      assert.deepEqual((await s.applyRetention(P1, due)).removed, [{ fileId: FA, version: 2 }]);
      assert.equal((await s.getFile(P1, FA))!.currentVersion, 4);
      /* ⚠ Default (null) keeps everything, whatever the ages. */
      await s.createPlanroom(planroom(P2));
      await addFile(s, P2, FB, HASH("9"), "/", "b.pdf", T);
      await newVersion(s, P2, FB, HASH("8"), T + DAY);
      assert.deepEqual((await s.applyRetention(P2, T + 9000 * DAY)).removed, []);
    } finally { done(); }
  });

  test(`[${b.name}] retention keeps a version a markup set is pinned to, and one a LIVE Huddle reviews — until that Huddle is purged`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1, { retentionDays: 1 }));
      await addFile(s, P1, FA, HASH("1"), "/", "a.pdf", T);
      await addFile(s, P1, FB, HASH("5"), "/", "b.pdf", T);
      await newVersion(s, P1, FA, HASH("2"), T + DAY);
      await newVersion(s, P1, FB, HASH("6"), T + DAY);
      await s.createHuddle({ id: H1, title: "R", host: "ann@x", hostKeyHash: "hk", mode: "open", openRole: "markup", codeHash: "c", codeLookup: "l", state: "open", round: 1, retentionDays: 1, createdAt: T, updatedAt: T });
      assert.deepEqual(await s.putReview({ planroomId: P1, fileId: FA, version: 1, huddleId: H1, docId: "d1", at: T, by: "ann@x" }), { ok: true });
      await s.addMarkupSet({ id: "ms-bbbbbbbbbbbb", planroomId: P1, fileId: FB, version: 1, name: "set", huddleId: "h-zzzzzzzzzzzzzzzz", round: 1, docId: "d", markups: 1, at: T }, new Uint8Array([123, 125]));
      assert.deepEqual((await s.applyRetention(P1, T + 10 * DAY)).removed, [], "⚠⚠ a reviewed or marked-up version was removed");
      await s.purgeHuddle(H1, { at: T + 10 * DAY, by: "ann@x" });
      assert.deepEqual((await s.applyRetention(P1, T + 10 * DAY)).removed, [{ fileId: FA, version: 1 }], "a purged Huddle still pinned its version");
      /* A pin on removed bytes is refused — a new share or review cannot point at nothing. */
      assert.deepEqual(await s.putShare({ linkId: "ps-x", planroomId: P1, fileId: FA, version: 1 }), { ok: false, reason: "removed" });
      assert.deepEqual(await s.putShare({ linkId: "ps-y", planroomId: P1, fileId: FA, version: 9 }), { ok: false, reason: "missing" });
    } finally { done(); }
  });

  test(`[${b.name}] retention never releases bytes another version still names`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1, { retentionDays: 1 }));
      await addFile(s, P1, FA, HASH("1"), "/", "a.pdf", T);
      await addFile(s, P1, FB, HASH("1"), "/", "same-bytes.pdf", T); // the same drawing, filed twice
      await newVersion(s, P1, FA, HASH("2"), T + DAY);
      const r = await s.applyRetention(P1, T + 10 * DAY);
      assert.deepEqual(r.removed, [{ fileId: FA, version: 1 }]);
      assert.deepEqual(r.released, [], "⚠ released bytes the other file's current version still names");
      assert.notEqual(await s.getBlob(pdfBlobKey(HASH("1"))), null);
    } finally { done(); }
  });

  test(`[${b.name}] a markup set attaches once per (Huddle, round, document) — a retried hook cannot make two`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1));
      await addFile(s, P1, FA, HASH("1"));
      const m = { id: "ms-cccccccccccc", planroomId: P1, fileId: FA, version: 1, name: "Huddle: L2, Round 1 — 2 markups", huddleId: H1, round: 1, docId: "d1", markups: 2, at: T };
      const a = await s.addMarkupSet(m, new Uint8Array([1]));
      const again = await s.addMarkupSet({ ...m, id: "ms-dddddddddddd" }, new Uint8Array([2]));
      assert.equal(a.ok && a.created, true);
      assert.equal(again.ok && again.created, false);
      assert.equal(again.ok && again.set.id, "ms-cccccccccccc");
      assert.equal((await s.listMarkupSets(P1)).length, 1);
      assert.equal(await s.getBlob(markupSetBlobKey(P1, "ms-dddddddddddd")), null);
    } finally { done(); }
  });

  test(`[${b.name}] deleting a Plan Room leaves a tombstone and takes exactly its own rooms and blobs`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1, { passwordHash: "pw" }));
      await s.createPlanroom(planroom(P2));
      await addFile(s, P1, FA, HASH("1"));
      await addFile(s, P2, FA, HASH("2"));
      await s.addMarkupSet({ id: "ms-eeeeeeeeeeee", planroomId: P1, fileId: FA, version: 1, name: "s", huddleId: H1, round: 1, docId: "d", markups: 0, at: T }, new Uint8Array([1]));
      const rooms = [planroomControlRoom(P1), planroomFileRoom(P1, FA), planroomControlRoom(P2), planroomFileRoom(P2, FA), "project:seq-1", "doc:p/d1"];
      for (const r of rooms) await s.saveSnapshot(r, snap(r));
      await s.putPlanroomInvite({ planroomId: P1, email: "bob@x", role: "markup", invitedAt: T });
      await s.appendPlanroomEvent({ planroomId: P1, at: T, who: "bob@x", what: "join" });

      const released = await s.deletePlanroom(P1, T + 5, "ann@x");
      assert.deepEqual(released, [pdfBlobKey(HASH("1"))]);
      assert.equal(await s.deletePlanroom(P1, T + 6, "ann@x"), null, "a tombstone is not deleted twice");
      const t = (await s.getPlanroom(P1))!;
      assert.equal(t.state, "deleted");
      assert.equal(t.deletedAt, T + 5);
      assert.equal(t.passwordHash, undefined, "a person's password hash outlived the Plan Room");
      assert.equal(t.hostKeyHash, "");
      assert.equal(t.codeLookup, `cl-${P1}`, "the code lookup is KEPT so a correct code answers 'deleted', not 'bad code'");
      assert.deepEqual((await s.listPlanroomEvents(P1)).map((e) => e.what), ["delete"], "the attendance record outlived the Plan Room");
      assert.deepEqual(await s.listPlanroomInvites(P1), []);
      assert.equal(await s.loadSnapshot(planroomControlRoom(P1)), null);
      assert.equal(await s.loadSnapshot(planroomFileRoom(P1, FA)), null);
      assert.equal(await s.getBlob(markupSetBlobKey(P1, "ms-eeeeeeeeeeee")), null);
      for (const kept of [planroomControlRoom(P2), planroomFileRoom(P2, FA), "project:seq-1", "doc:p/d1"]) {
        assert.notEqual(await s.loadSnapshot(kept), null, `⚠⚠ ${kept} went with ANOTHER Plan Room`);
      }
      assert.notEqual(await s.getBlob(pdfBlobKey(HASH("2"))), null);
      /* Nothing mutates a tombstone. */
      assert.deepEqual(await s.createFolder(P1, "/A", "x", T), { ok: false, reason: "gone" });
      const add = await s.addFile({ planroomId: P1, fileId: FB, folder: "/", name: "x.pdf", addedBy: "x", addedAt: T, pdfHash: HASH("3"), bytes: 1 }, PDF(1));
      assert.deepEqual(add, { ok: false, reason: "gone" });
    } finally { done(); }
  });
}

test("⚠ memory and SQLite agree, record for record, after the same history", async () => {
  const outs: unknown[] = [];
  for (const b of backends()) {
    const { store: s, done } = b.make();
    try {
      await s.createPlanroom(planroom(P1, { retentionDays: 1 }));
      await s.createFolder(P1, "/A", "ann@x", T);
      await addFile(s, P1, FA, HASH("1"), "/A", "a.pdf", T);
      await addFile(s, P1, FB, HASH("2"), "/", "b.pdf", T);
      await newVersion(s, P1, FA, HASH("3"), T + DAY);
      await s.checkout(P1, FB, { holder: "sam@x", since: T, mode: "document", note: "n" });
      await s.putPlanroomInvite({ planroomId: P1, email: "bob@x", role: "view", invitedAt: T });
      await s.putPlanroomInvite({ planroomId: P1, email: "bob@x", role: "manage", invitedAt: T + 9 });
      await s.applyRetention(P1, T + 5 * DAY);
      outs.push({
        p: await s.getPlanroom(P1), folders: await s.listFolders(P1), files: await s.listFiles(P1),
        va: await s.listVersions(P1, FA), vb: await s.listVersions(P1, FB), inv: await s.listPlanroomInvites(P1),
      });
    } finally { done(); }
  }
  assert.deepEqual(outs[0], outs[1]);
});
