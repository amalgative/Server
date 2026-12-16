/**
 * The Huddle store — `docs/HUDDLE.md` §A2.1, §A11 step 2.
 *
 * ⚠⚠ **Every case runs against BOTH backends**, SQLite and memory, and one case
 * compares them directly. The memory store is what most tests elsewhere use; if it
 * answered differently from the SQLite store a Huddle actually lives in, those tests
 * would be green about a server nobody runs.
 *
 * The gate §A11 names for this step: **a blob referenced by two Huddle documents
 * survives deleting one.** The rest are the ways a purge goes wrong quietly — taking
 * another Huddle's room with it, taking a Sequence project's room with it, or leaving
 * an orphan blob nobody will ever reclaim.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomSnapshot } from "@amalgative/protocol";
import {
  CloudStore,
  FakePg,
  FakeRedis,
  FakeS3,
  MemoryStore,
  SqliteStore,
  hasHuddleStore,
  huddleControlRoom,
  huddleDocumentRoom,
  pdfBlobKey,
  type HuddleCapableStore,
  type HuddleDocumentRecord,
  type HuddleRecord,
} from "@amalgative/storage";

const T = 1_800_000_000_000;
const H1 = "h-aaaaaaaaaaaaaaaa";
const H2 = "h-bbbbbbbbbbbbbbbb";
const SHARED = "a".repeat(64); // one drawing, used by BOTH Huddles
const ONLY_H1 = "b".repeat(64);

const huddle = (id: string, over: Partial<HuddleRecord> = {}): HuddleRecord => ({
  id, title: `Review ${id}`, host: "ann@x", hostKeyHash: "hk", mode: "invite", openRole: "markup",
  codeHash: `ch-${id}`, codeLookup: `cl-${id}`, state: "open", round: 1, retentionDays: 30,
  createdAt: T, updatedAt: T, ...over,
});
const doc = (huddleId: string, docId: string, pdfHash: string, position = 0): HuddleDocumentRecord => ({
  huddleId, docId, name: `${docId}.pdf`, pdfHash, bytes: 1000, status: "open", position, addedBy: "ann@x", addedAt: T,
});
const snap = (room: string): RoomSnapshot => ({ room, markups: {}, layers: {}, pages: {}, clock: 1 });

/** Both backends, each fresh. The SQLite one is a real file in a temp dir. */
function backends(): { name: string; make: () => { store: HuddleCapableStore; done: () => void } }[] {
  return [
    { name: "memory", make: () => ({ store: new MemoryStore(), done: () => {} }) },
    {
      name: "sqlite",
      make: () => {
        const dir = mkdtempSync(join(tmpdir(), "amed-huddle-"));
        const store = new SqliteStore(join(dir, "store.db"));
        return { store, done: () => { void store.close(); rmSync(dir, { recursive: true, force: true }); } };
      },
    },
  ];
}

/** Two Huddles sharing one drawing, each with rooms, plus rooms that belong to NEITHER. */
async function seed(s: HuddleCapableStore): Promise<void> {
  await s.createHuddle(huddle(H1));
  await s.createHuddle(huddle(H2));
  await s.putHuddleDocument(doc(H1, "a-101", SHARED, 0));
  await s.putHuddleDocument(doc(H1, "a_102", ONLY_H1, 1)); // ⚠ an underscore: LIKE's wildcard
  await s.putHuddleDocument(doc(H2, "a-101", SHARED, 0));
  await s.putBlob(pdfBlobKey(SHARED), new Uint8Array([1, 2, 3]));
  await s.putBlob(pdfBlobKey(ONLY_H1), new Uint8Array([4, 5, 6]));
  for (const room of [
    huddleControlRoom(H1), huddleDocumentRoom(H1, "a-101"), huddleDocumentRoom(H1, "a_102"),
    huddleControlRoom(H2), huddleDocumentRoom(H2, "a-101"),
    "project:seq-proj-1", // a Sequence project in the SAME slot — must survive every purge here
    "doc:p/d1", // an ordinary Redline document room
  ]) await s.saveSnapshot(room, snap(room));
  await s.appendOps(huddleDocumentRoom(H1, "a-101"), [], 1);
}

for (const b of backends()) {
  test(`[${b.name}] ⚠⚠⚠ THE GATE: a PDF shared by two Huddles survives deleting one of them`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      assert.equal(await s.pdfReferences(SHARED), 2, "the control — both Huddles reference the shared drawing");

      const released = await s.deleteHuddle(H1);
      /* Only H1's private drawing goes. The shared one is still H2's. */
      assert.deepEqual(released, [pdfBlobKey(ONLY_H1)]);
      assert.notEqual(await s.getBlob(pdfBlobKey(SHARED)), null, "⚠⚠ the SHARED drawing was deleted while H2 still uses it");
      assert.equal(await s.getBlob(pdfBlobKey(ONLY_H1)), null, "H1's own drawing was left behind — an orphan nothing reclaims");
      assert.equal(await s.pdfReferences(SHARED), 1);

      /* And the last reference going releases it — so nothing leaks either. */
      assert.deepEqual(await s.deleteHuddle(H2), [pdfBlobKey(SHARED)]);
      assert.equal(await s.getBlob(pdfBlobKey(SHARED)), null);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ a purge takes exactly its own rooms — not another Huddle's, not a Sequence project's`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      await s.deleteHuddle(H1);
      for (const gone of [huddleControlRoom(H1), huddleDocumentRoom(H1, "a-101"), huddleDocumentRoom(H1, "a_102")]) {
        assert.equal(await s.loadSnapshot(gone), null, `${gone} survived its Huddle's purge`);
      }
      assert.deepEqual(await s.opsSince(huddleDocumentRoom(H1, "a-101"), 0), [], "the op log survived the purge");
      for (const kept of [huddleControlRoom(H2), huddleDocumentRoom(H2, "a-101"), "project:seq-proj-1", "doc:p/d1"]) {
        assert.notEqual(await s.loadSnapshot(kept), null, `⚠⚠ ${kept} was deleted by ANOTHER Huddle's purge`);
      }
      /* The rows went too — and only H1's. */
      assert.equal(await s.getHuddle(H1), null);
      assert.deepEqual(await s.listHuddleDocuments(H1), []);
      assert.notEqual(await s.getHuddle(H2), null);
      assert.equal((await s.listHuddleDocuments(H2)).length, 1);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ two Huddles can never answer the same code`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createHuddle(huddle(H1, { codeLookup: "same" }));
      await assert.rejects(s.createHuddle(huddle(H2, { codeLookup: "same" })), /UNIQUE|code_lookup/);
      assert.equal((await s.findHuddleByCodeLookup("same"))?.id, H1, "the join finds exactly the first");
      assert.equal(await s.findHuddleByCodeLookup("nope"), null);
    } finally { done(); }
  });

  test(`[${b.name}] a Huddle round-trips every field, and an update changes only what it says`, async () => {
    const { store: s, done } = b.make();
    try {
      const full = huddle(H1, { passwordHash: "ph", purgeAt: T + 99, retentionDays: null, mode: "open", openRole: "view" });
      await s.createHuddle(full);
      assert.deepEqual(await s.getHuddle(H1), full);
      const finished = { ...full, state: "finished" as const, round: 2, updatedAt: T + 5 };
      await s.updateHuddle(finished);
      assert.deepEqual(await s.getHuddle(H1), finished);
      await assert.rejects(s.updateHuddle(huddle(H2)), /no huddle/, "updating a Huddle that does not exist must fail loudly");
    } finally { done(); }
  });

  test(`[${b.name}] documents, invites, rounds, events and hosts all round-trip in order`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createHuddle(huddle(H1));
      await s.putHuddleDocument(doc(H1, "late", SHARED, 2));
      await s.putHuddleDocument(doc(H1, "early", SHARED, 0));
      assert.deepEqual((await s.listHuddleDocuments(H1)).map((d) => d.docId), ["early", "late"], "ordered by position");

      await s.putHuddleInvite({ huddleId: H1, email: "bo@x", role: "markup", invitedAt: T });
      await s.putHuddleInvite({ huddleId: H1, email: "bo@x", role: "manage", invitedAt: T, verifiedAt: T + 1 }); // upsert
      assert.deepEqual(await s.listHuddleInvites(H1), [{ huddleId: H1, email: "bo@x", role: "manage", invitedAt: T, verifiedAt: T + 1 }]);
      await s.removeHuddleInvite(H1, "bo@x");
      assert.deepEqual(await s.listHuddleInvites(H1), []);

      await s.putHuddleRound({ huddleId: H1, round: 1, openedAt: T });
      await s.putHuddleRound({ huddleId: H1, round: 1, openedAt: T, finishedAt: T + 9, finishedBy: "ann@x", clocks: { "a-101": 42 } });
      assert.deepEqual(await s.listHuddleRounds(H1), [
        { huddleId: H1, round: 1, openedAt: T, finishedAt: T + 9, finishedBy: "ann@x", clocks: { "a-101": 42 } },
      ]);

      /* ⚠ Two events in the SAME millisecond keep the order they happened in. */
      await s.appendHuddleEvent({ huddleId: H1, at: T, who: "ann@x", what: "create" });
      await s.appendHuddleEvent({ huddleId: H1, at: T, who: "ann@x", what: "add-document", detail: "a-101" });
      assert.deepEqual((await s.listHuddleEvents(H1)).map((e) => e.what), ["create", "add-document"]);

      await s.upsertHuddleHost({ identity: "cy@x", codeHash: "c1", addedAt: T, addedBy: "admin" });
      await s.upsertHuddleHost({ identity: "cy@x", codeHash: "c2", addedAt: T, addedBy: "admin" }); // a re-issued code
      assert.equal((await s.getHuddleHost("cy@x"))?.codeHash, "c2");
      assert.equal((await s.listHuddleHosts()).length, 1);
      await s.removeHuddleHost("cy@x");
      assert.equal(await s.getHuddleHost("cy@x"), null);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠ what a caller is handed is a COPY — mutating it changes nothing stored`, async () => {
    const { store: s, done } = b.make();
    try {
      await s.createHuddle(huddle(H1));
      const got = (await s.getHuddle(H1))!;
      got.state = "purged";
      got.title = "tampered";
      assert.equal((await s.getHuddle(H1))!.state, "open", "⚠ the stored Huddle changed because a caller edited what it was given");
    } finally { done(); }
  });

  test(`[${b.name}] deleting a Huddle that does not exist releases nothing and touches nothing`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      assert.deepEqual(await s.deleteHuddle("h-zzzzzzzzzzzzzzzz"), []);
      assert.equal(await s.pdfReferences(SHARED), 2);
      assert.notEqual(await s.loadSnapshot("project:seq-proj-1"), null);
    } finally { done(); }
  });
}

test("⚠⚠ the two backends answer IDENTICALLY — the memory store is not a different server", async () => {
  const results: unknown[] = [];
  for (const b of backends()) {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      await s.putHuddleInvite({ huddleId: H1, email: "bo@x", role: "view", invitedAt: T });
      await s.putHuddleRound({ huddleId: H1, round: 1, openedAt: T, clocks: { x: 1 } });
      results.push({
        huddles: await s.listHuddles(),
        docs: await s.listHuddleDocuments(H1),
        invites: await s.listHuddleInvites(H1),
        rounds: await s.listHuddleRounds(H1),
        released: await s.deleteHuddle(H1),
        after: await s.listHuddles(),
      });
    } finally { done(); }
  }
  assert.equal(results.length, 2, "both backends ran");
  assert.deepEqual(results[0], results[1]);
});

test("⚠ 0.7.3 is self-hosted only, stated in code: the cloud store hosts no Huddles", () => {
  assert.equal(hasHuddleStore(new MemoryStore()), true);
  const dir = mkdtempSync(join(tmpdir(), "amed-huddle-"));
  const sqlite = new SqliteStore(join(dir, "s.db"));
  try {
    assert.equal(hasHuddleStore(sqlite), true);
  } finally {
    void sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
  /* ⚠ If this starts returning true, cloud Huddles exist — which needs per-person
     sign-in first (owner, 2026-09-22). It should be a decision, not a side effect. */
  assert.equal(hasHuddleStore(new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() })), false);
});
