/**
 * Purging a Huddle and leaving a tombstone — `docs/HUDDLE.md` §A8, §A11 step 8.
 *
 * ⚠⚠ **Every case runs against BOTH backends**, on `huddleStore.test.ts`'s pattern, and
 * one compares them directly.
 *
 * These are the ways a purge goes wrong QUIETLY — each one leaves every other test green:
 * - the tombstone loses the code lookup, so a person with a real invitation is told
 *   they typed their code wrong (`bad-code`) instead of "this Huddle was deleted";
 * - an OPEN Huddle that somehow carries a `purgeAt` gets swept while people work in it;
 * - a Huddle reopened between the sweeper's listing and its purge is purged anyway;
 * - a drawing another Huddle still uses is released with the one being purged;
 * - an upload that landed one second before the sweep loses its blob;
 * - a failed purge half-happens.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomSnapshot } from "@amalgative/protocol";
import {
  MemoryStore,
  RETENTION_ACTOR,
  SqliteStore,
  huddleBlobPrefix,
  huddleControlRoom,
  huddleDocumentRoom,
  isDueForPurge,
  pdfBlobKey,
  type HuddleCapableStore,
  type HuddleDocumentRecord,
  type HuddleRecord,
} from "@amalgative/storage";

const T = 1_800_000_000_000;
const DUE = T + 30 * 86_400_000; // the finished Huddle's purge date
const H1 = "h-aaaaaaaaaaaaaaaa"; // finished, due at DUE — the one purged
const H2 = "h-bbbbbbbbbbbbbbbb"; // open, still in use, shares a drawing with H1
const SHARED = "a".repeat(64);
const ONLY_H1 = "b".repeat(64);
const ARCHIVE_H1 = `${huddleBlobPrefix(H1)}round-1/a-101.snapshot.json`;
const ARCHIVE_H2 = `${huddleBlobPrefix(H2)}round-1/a-101.snapshot.json`;

const huddle = (id: string, over: Partial<HuddleRecord> = {}): HuddleRecord => ({
  id, title: `Review ${id}`, host: "ann@x", hostKeyHash: "scrypt$hk", mode: "invite", openRole: "markup",
  codeHash: `ch-${id}`, codeLookup: `cl-${id}`, state: "open", round: 1, retentionDays: 30,
  createdAt: T, updatedAt: T, ...over,
});
const doc = (huddleId: string, docId: string, pdfHash: string, position = 0): HuddleDocumentRecord => ({
  huddleId, docId, name: `${docId}.pdf`, pdfHash, bytes: 1000, status: "open", position, addedBy: "ann@x", addedAt: T,
});
const snap = (room: string): RoomSnapshot => ({ room, markups: {}, layers: {}, pages: {}, clock: 1 });

function backends(): { name: string; make: () => { store: HuddleCapableStore; done: () => void } }[] {
  return [
    { name: "memory", make: () => ({ store: new MemoryStore(), done: () => {} }) },
    {
      name: "sqlite",
      make: () => {
        const dir = mkdtempSync(join(tmpdir(), "amed-purge-"));
        const store = new SqliteStore(join(dir, "store.db"));
        return { store, done: () => { void store.close(); rmSync(dir, { recursive: true, force: true }); } };
      },
    },
  ];
}

/** H1 finished and due, with everything a Huddle can hold; H2 live, sharing a drawing; rooms that are neither's. */
async function seed(s: HuddleCapableStore): Promise<void> {
  await s.createHuddle(huddle(H1, { state: "finished", purgeAt: DUE, passwordHash: "scrypt$pw", updatedAt: T + 5 }));
  await s.createHuddle(huddle(H2));
  await s.putHuddleDocument(doc(H1, "a-101", SHARED, 0));
  await s.putHuddleDocument(doc(H1, "a_102", ONLY_H1, 1));
  await s.putHuddleDocument(doc(H2, "a-101", SHARED, 0));
  await s.putHuddleInvite({ huddleId: H1, email: "bo@x", role: "markup", invitedAt: T });
  await s.putHuddleInvite({ huddleId: H2, email: "bo@x", role: "markup", invitedAt: T });
  await s.putHuddleRound({ huddleId: H1, round: 1, openedAt: T, finishedAt: T + 5, finishedBy: "ann@x", clocks: { "a-101": 3 } });
  await s.putHuddleRound({ huddleId: H2, round: 1, openedAt: T });
  await s.appendHuddleEvent({ huddleId: H1, at: T, who: "ann@x", what: "create" });
  await s.appendHuddleEvent({ huddleId: H1, at: T + 1, who: "bo@x", what: "join", detail: "markup" });
  await s.appendHuddleEvent({ huddleId: H2, at: T, who: "ann@x", what: "create" });
  await s.putBlob(pdfBlobKey(SHARED), new Uint8Array([1]));
  await s.putBlob(pdfBlobKey(ONLY_H1), new Uint8Array([2]));
  await s.putBlob(ARCHIVE_H1, new Uint8Array([3]));
  await s.putBlob(ARCHIVE_H2, new Uint8Array([4]));
  for (const room of [
    huddleControlRoom(H1), huddleDocumentRoom(H1, "a-101"), huddleDocumentRoom(H1, "a_102"),
    huddleControlRoom(H2), huddleDocumentRoom(H2, "a-101"),
    "project:seq-proj-1", // a Sequence project in the SAME slot
    "doc:p/d1", // an ordinary Redline document room
  ]) await s.saveSnapshot(room, snap(room));
  await s.appendOps(huddleDocumentRoom(H1, "a-101"), [{ kind: "delete", docId: "a-101", id: "m1", ts: 1, author: "A" } as never], 2);
}

const purge = (s: HuddleCapableStore, id: string, at: number, onlyIfDue = true) =>
  s.purgeHuddle(id, { at, by: RETENTION_ACTOR, onlyIfDue });

test("isDueForPurge — FINISHED only, and the boundary is inclusive", () => {
  assert.equal(isDueForPurge({ state: "finished", purgeAt: 100 }, 100), true, "purgeAt === now is due (§A8: purge_at <= now)");
  assert.equal(isDueForPurge({ state: "finished", purgeAt: 100 }, 99), false, "a millisecond early is not due");
  assert.equal(isDueForPurge({ state: "finished", purgeAt: undefined }, 100), false, "'keep until I delete it' is never due");
  assert.equal(isDueForPurge({ state: "open", purgeAt: 1 }, 100), false, "⚠⚠ an OPEN Huddle is never swept");
  assert.equal(isDueForPurge({ state: "finishing", purgeAt: 1 }, 100), false, "⚠⚠ a FINISHING Huddle is never swept");
  assert.equal(isDueForPurge({ state: "purged", purgeAt: 1 }, 100), false, "a tombstone is never swept again");
});

for (const b of backends()) {
  test(`[${b.name}] ⚠⚠⚠ the purge leaves a TOMBSTONE a correct code can still find`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      const before = (await s.getHuddle(H1))!;
      const AT = DUE + 7; // purged a little after it was due
      assert.deepEqual(await purge(s, H1, AT), [pdfBlobKey(ONLY_H1)]);

      const t = await s.getHuddle(H1);
      assert.ok(t, "⚠⚠ the Huddle row was deleted — a late link now answers 'not found', not 410");
      assert.deepEqual(t, {
        id: H1, title: before.title, host: before.host, mode: before.mode, openRole: before.openRole,
        codeHash: before.codeHash, codeLookup: before.codeLookup,
        hostKeyHash: "", state: "purged", round: before.round, retentionDays: before.retentionDays,
        purgeAt: AT, createdAt: before.createdAt, updatedAt: AT,
      }, "the tombstone keeps title, code and dates; drops the password and host key");
      assert.equal("passwordHash" in t, false, "the password hash outlived the Huddle");
      assert.equal((await s.findHuddleByCodeLookup(before.codeLookup))?.id, H1,
        "⚠⚠ the code lookup is gone — a joiner with the RIGHT code would be told 'bad-code'");
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ the purge takes everything else the Huddle held — and only its own`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      await purge(s, H1, DUE);
      assert.deepEqual(await s.listHuddleDocuments(H1), []);
      assert.deepEqual(await s.listHuddleInvites(H1), []);
      assert.deepEqual(await s.listHuddleRounds(H1), []);
      for (const gone of [huddleControlRoom(H1), huddleDocumentRoom(H1, "a-101"), huddleDocumentRoom(H1, "a_102")]) {
        assert.equal(await s.loadSnapshot(gone), null, `${gone} survived its Huddle's purge`);
      }
      assert.deepEqual(await s.opsSince(huddleDocumentRoom(H1, "a-101"), 0), [], "the op log survived the purge");
      assert.equal(await s.getBlob(ARCHIVE_H1), null, "a round archive (§A5) survived the purge");

      /* ⚠ The audit: attendees' names go; one line says the purge happened. */
      const events = await s.listHuddleEvents(H1);
      assert.equal(events.length, 1, "the attendance record outlived the retention promise");
      assert.deepEqual({ ...events[0], detail: JSON.parse(events[0]!.detail!) },
        { huddleId: H1, at: DUE, who: RETENTION_ACTOR, what: "purge", detail: { due: DUE, released: 1 } });

      /* Not another Huddle's, not a Sequence project's, not an ordinary room's. */
      for (const kept of [huddleControlRoom(H2), huddleDocumentRoom(H2, "a-101"), "project:seq-proj-1", "doc:p/d1"]) {
        assert.notEqual(await s.loadSnapshot(kept), null, `⚠⚠ ${kept} was deleted by ANOTHER Huddle's purge`);
      }
      assert.equal((await s.getHuddle(H2))?.state, "open");
      assert.equal((await s.listHuddleDocuments(H2)).length, 1);
      assert.equal((await s.listHuddleInvites(H2)).length, 1);
      assert.equal((await s.listHuddleRounds(H2)).length, 1);
      assert.equal((await s.listHuddleEvents(H2)).length, 1);
      assert.notEqual(await s.getBlob(ARCHIVE_H2), null, "⚠⚠ ANOTHER Huddle's round archive was deleted");
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠⚠ a drawing a live Huddle still uses SURVIVES; one only the purged Huddle used is released`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      assert.deepEqual(await purge(s, H1, DUE), [pdfBlobKey(ONLY_H1)]);
      assert.notEqual(await s.getBlob(pdfBlobKey(SHARED)), null, "⚠⚠ the SHARED drawing was deleted while H2 still uses it");
      assert.equal(await s.getBlob(pdfBlobKey(ONLY_H1)), null, "H1's own drawing was left behind — an orphan nothing reclaims");
      assert.equal(await s.pdfReferences(SHARED), 1);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ a PDF uploaded into a NEW Huddle one second before the sweep survives it`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      const H3 = "h-cccccccccccccccc";
      await s.createHuddle(huddle(H3, { createdAt: DUE - 1000, updatedAt: DUE - 1000 }));
      await s.putHuddleDocument({ ...doc(H3, "new", ONLY_H1), addedAt: DUE - 1000 });
      assert.deepEqual(await purge(s, H1, DUE), [], "the purge released a blob a new upload names");
      assert.notEqual(await s.getBlob(pdfBlobKey(ONLY_H1)), null);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ onlyIfDue is decided on the STORED Huddle — open, finishing, early or undated is never purged`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      const h1 = (await s.getHuddle(H1))!;
      /* A reopen that landed after the sweeper listed H1 — its purgeAt cleared, state open. */
      for (const [why, stored] of [
        ["reopened (open, purgeAt cleared)", { ...h1, state: "open", purgeAt: undefined }],
        ["⚠ OPEN but still carrying a past purgeAt", { ...h1, state: "open" }],
        ["⚠ FINISHING with a past purgeAt", { ...h1, state: "finishing" }],
        ["finished, 'keep until I delete it'", { ...h1, purgeAt: undefined }],
        ["finished, due a millisecond later", { ...h1, purgeAt: DUE + 1 }],
      ] as [string, HuddleRecord][]) {
        await s.updateHuddle(stored);
        assert.equal(await purge(s, H1, DUE), null, `purged a Huddle that is ${why}`);
        assert.equal((await s.getHuddle(H1))?.state, stored.state, why);
        assert.equal((await s.listHuddleDocuments(H1)).length, 2, `${why}: its documents were deleted`);
        assert.notEqual(await s.loadSnapshot(huddleDocumentRoom(H1, "a-101")), null, `${why}: its room was deleted`);
        assert.notEqual(await s.getBlob(pdfBlobKey(ONLY_H1)), null, `${why}: its drawing was released`);
      }
      /* The control: back to due, and it goes. */
      await s.updateHuddle(h1);
      assert.notEqual(await purge(s, H1, DUE), null);
    } finally { done(); }
  });

  test(`[${b.name}] a host's delete (no onlyIfDue) purges an OPEN Huddle — the rule is the sweeper's, not the store's`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      assert.deepEqual(await s.purgeHuddle(H2, { at: T + 9, by: "ann@x" }), [], "H1 still holds the shared drawing");
      const t = (await s.getHuddle(H2))!;
      assert.equal(t.state, "purged");
      assert.deepEqual((await s.listHuddleEvents(H2)).map((e) => [e.who, e.what]), [["ann@x", "purge"]]);
    } finally { done(); }
  });

  test(`[${b.name}] ⚠⚠ a tombstone is never purged twice — its date and its one event stay put`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      await purge(s, H1, DUE);
      const tomb = await s.getHuddle(H1);
      const events = await s.listHuddleEvents(H1);
      assert.equal(await purge(s, H1, DUE + 86_400_000), null, "the sweeper re-purged a tombstone");
      assert.equal(await s.purgeHuddle(H1, { at: DUE + 86_400_000, by: "ann@x" }), null, "a delete re-purged a tombstone");
      assert.deepEqual(await s.getHuddle(H1), tomb, "the 'deleted on' date moved");
      assert.deepEqual(await s.listHuddleEvents(H1), events, "a second purge event was recorded");
    } finally { done(); }
  });

  test(`[${b.name}] purging a Huddle that does not exist does nothing`, async () => {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      assert.equal(await purge(s, "h-zzzzzzzzzzzzzzzz", DUE, false), null);
      assert.equal(await s.getHuddle("h-zzzzzzzzzzzzzzzz"), null, "a purge of nothing created a tombstone");
      assert.equal(await s.pdfReferences(SHARED), 2);
    } finally { done(); }
  });
}

test("⚠⚠ the two backends purge IDENTICALLY", async () => {
  const results: unknown[] = [];
  for (const b of backends()) {
    const { store: s, done } = b.make();
    try {
      await seed(s);
      results.push({
        released: await purge(s, H1, DUE),
        huddles: await s.listHuddles(),
        events: await s.listHuddleEvents(H1),
        again: await purge(s, H1, DUE),
      });
    } finally { done(); }
  }
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], results[1]);
});

/* ── SQLite only: the transaction ─────────────────────────────────────────── */

function sqlite(): { s: SqliteStore; raw: { exec(sql: string): void }; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "amed-purge-tx-"));
  const s = new SqliteStore(join(dir, "store.db"));
  /* ⚠ Reaching past `private` on purpose: the only way to make a purge fail at its LAST
     step is a trigger on the table it writes last. */
  const raw = (s as unknown as { db: { exec(sql: string): void } }).db;
  return { s, raw, done: () => { void s.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("[sqlite] ⚠⚠ a purge that fails at its last step leaves NOTHING half-done", async () => {
  const { s, raw, done } = sqlite();
  try {
    await seed(s);
    raw.exec("CREATE TRIGGER no_tombstone BEFORE UPDATE ON huddles BEGIN SELECT RAISE(ABORT, 'refused for the test'); END");
    await assert.rejects(purge(s, H1, DUE), /refused for the test/);
    assert.equal((await s.getHuddle(H1))?.state, "finished");
    assert.equal((await s.listHuddleDocuments(H1)).length, 2, "documents were deleted by a purge that failed");
    assert.equal((await s.listHuddleEvents(H1)).length, 2, "events were deleted by a purge that failed");
    assert.notEqual(await s.loadSnapshot(huddleDocumentRoom(H1, "a-101")), null, "a room was deleted by a purge that failed");
    assert.notEqual(await s.getBlob(pdfBlobKey(ONLY_H1)), null, "a blob was released by a purge that failed");
    assert.notEqual(await s.getBlob(ARCHIVE_H1), null, "an archive was deleted by a purge that failed");
  } finally { done(); }
});

test("[sqlite] ⚠⚠ nothing else can run INSIDE the purge's transaction — an upload beside a failing purge is kept", async () => {
  /* If the transaction awaited anything between BEGIN and COMMIT, the document write
     below would execute on the same connection INSIDE it, and the purge's ROLLBACK would
     silently undo a write that had reported success. */
  const { s, raw, done } = sqlite();
  try {
    await seed(s);
    raw.exec("CREATE TRIGGER no_tombstone BEFORE UPDATE ON huddles BEGIN SELECT RAISE(ABORT, 'refused for the test'); END");
    const p = purge(s, H1, DUE);
    const q = s.putHuddleDocument(doc(H2, "uploaded-meanwhile", ONLY_H1, 5));
    await assert.rejects(p);
    await q;
    assert.deepEqual((await s.listHuddleDocuments(H2)).map((d) => d.docId).sort(), ["a-101", "uploaded-meanwhile"],
      "⚠⚠ a document written beside the purge was rolled back WITH it");
  } finally { done(); }
});
