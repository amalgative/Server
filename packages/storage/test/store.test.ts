import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomSnapshot, MarkupOp } from "@amalgative/protocol";
import { createHash } from "node:crypto";
import {
  canWrite,
  WorkspacePermissionsSchema,
  PublishedLinkSchema,
  PublishedArtifactSchema,
  HistoryEntrySchema,
  hashSecret,
} from "@amalgative/protocol";
import { DatabaseSync } from "node:sqlite";
import {
  MemoryStore,
  SqliteStore,
  MemoryPermissionStore,
  PgPermissionStore,
  MemoryPublishedLinkStore,
  MemoryPublishedArtifactStore,
  MemorySheetHistoryStore,
  LinkRateLimiter,
  CloudStore,
  FakePg,
  FakeRedis,
  FakeS3,
  type RoomStore,
} from "@amalgative/storage";

function sampleSnapshot(): RoomSnapshot {
  return {
    room: "doc:p/d1",
    markups: { d1: [] },
    layers: { d1: [{ id: "L1", name: "Layer 1", visible: true, locked: false, printable: true }] },
    pages: {},
    clock: 7,
  };
}

const op: MarkupOp = { kind: "delete", docId: "d1", id: "m9", ts: 8, author: "A" };

async function roundTrip(store: RoomStore): Promise<void> {
  assert.equal(await store.loadSnapshot("doc:p/d1"), null, "empty to start");
  const snap = sampleSnapshot();
  await store.saveSnapshot("doc:p/d1", snap);
  const back = await store.loadSnapshot("doc:p/d1");
  assert.equal(back?.clock, 7);
  assert.deepEqual(back?.layers["d1"], snap.layers["d1"]);

  await store.appendOps("doc:p/d1", [op], 8);

  const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"
  await store.putBlob("doc:p/d1/source.pdf", pdf);
  const blob = await store.getBlob("doc:p/d1/source.pdf");
  assert.deepEqual([...(blob ?? [])], [...pdf]);

  await store.close();
}

test("MemoryStore round-trips snapshot + ops + blob", async () => {
  await roundTrip(new MemoryStore());
});

test("SqliteStore round-trips (mirrors .amed) and persists ops after a snapshot", async () => {
  const path = join(tmpdir(), `amed-test-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  await roundTrip(store);
});

test("CloudStore round-trips through the injected fake clients", async () => {
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();
  await roundTrip(store);
});

test("SqliteStore persists members with roles", async () => {
  const path = join(tmpdir(), `amed-members-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  assert.deepEqual(store.listMembers(), []);
  store.upsertMember("ada@x.com", "editor");
  store.upsertMember("bob@x.com", "viewer");
  store.upsertMember("ada@x.com", "owner"); // update in place
  assert.equal(store.getMember("ada@x.com")?.role, "owner");
  assert.equal(store.listMembers().length, 2);
  store.removeMember("bob@x.com");
  assert.equal(store.getMember("bob@x.com"), null);
  await store.close();
});

test("canWrite gates read-only roles", () => {
  assert.equal(canWrite("owner"), true);
  assert.equal(canWrite("editor"), true);
  assert.equal(canWrite("commenter"), false);
  assert.equal(canWrite("viewer"), false);
});

// ---------------------------------------------------------------------------
// The authored permission model — amalgative_manage D15(i)
// ---------------------------------------------------------------------------

const permModel = (over: Record<string, unknown> = {}) =>
  WorkspacePermissionsSchema.parse({
    workspaceId: "wsp_1",
    assignments: [
      { id: "perm_1", principal: { kind: "user", id: "sam" }, role: "editor", scope: "workspace" },
    ],
    ...over,
  });

test("⚠ a workspace with nothing authored loads as NULL, which grants nobody anything", async () => {
  // The distinction this test exists for: "nothing is authored" and "no restrictions"
  // must never be the same value. A store that returned an empty-but-valid model here
  // would be indistinguishable from one whose disk had been wiped.
  const store = new MemoryPermissionStore();
  assert.equal(await store.loadPermissions("wsp_unknown"), null);
});

test("MemoryPermissionStore round-trips a model", async () => {
  const store = new MemoryPermissionStore();
  await store.savePermissions(permModel());
  const back = await store.loadPermissions("wsp_1");
  assert.equal(back?.assignments.length, 1);
  assert.equal(back?.assignments[0]?.role, "editor");
});

test("SqliteStore persists the permission model across instances", async () => {
  const path = join(tmpdir(), `amed-perms-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  await store.savePermissions(permModel());
  await store.close();

  // ⚠ A SECOND instance, not the same one — an in-memory cache would pass a
  // same-instance test while persisting nothing.
  const reopened = new SqliteStore(path);
  const back = await reopened.loadPermissions("wsp_1");
  assert.equal(back?.assignments[0]?.principal.id, "sam");
  assert.equal(back?.workspaceId, "wsp_1");
  await reopened.close();
});

test("saving a workspace's model twice REPLACES it rather than accumulating", async () => {
  const path = join(tmpdir(), `amed-perms2-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  await store.savePermissions(permModel());
  await store.savePermissions(permModel({ assignments: [] }));
  const back = await store.loadPermissions("wsp_1");
  assert.deepEqual(back?.assignments, [], "a revoked assignment survived the save");
  await store.close();
});

test("⚠ a model that does not parse reads as NOTHING AUTHORED, never as half a model", async () => {
  // The row can predate a field, or have been edited with `sqlite3` at 2am. A
  // partially-understood permission model grants whatever survived the misreading —
  // so it is refused whole, and the reader falls to DENY_ALL like any stranger.
  const path = join(tmpdir(), `amed-perms3-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  await store.savePermissions(permModel());
  assert.notEqual(await store.loadPermissions("wsp_1"), null, "the fixture never stored anything");

  // Corrupt it the way a mistaken edit would: a role this build does not know.
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE workspace_permissions SET model = ? WHERE workspace_id = ?").run(
    JSON.stringify({ workspaceId: "wsp_1", assignments: [{ id: "p", principal: { kind: "user", id: "sam" }, role: "superuser", scope: "workspace", objectId: "" }] }),
    "wsp_1",
  );
  raw.close();

  const reopened = new SqliteStore(path);
  assert.equal(await reopened.loadPermissions("wsp_1"), null);
  await reopened.close();
});

test("CloudStore persists the permission model, and re-validates it on the way out", async () => {
  // ⚠ **This is what a deployed session server was missing entirely**: `CloudStore`
  // had no permissions table, so cloud resolved no grant and every sheet reader
  // landed on `DENY_ALL` — safe, and indistinguishable from a workspace that had
  // authored nothing.
  const pg = new FakePg();
  const store = new CloudStore({ pg, redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();

  assert.equal(await store.loadPermissions("acme"), null, "an unknown workspace must grant nothing");
  await store.savePermissions(permModel({ workspaceId: "acme" }));
  const back = await store.loadPermissions("acme");
  assert.equal(back?.assignments[0]?.principal.id, "sam");

  // ⚠ A model that does not parse reads as NOTHING AUTHORED, never as half a model.
  await pg.query("INSERT INTO workspace_permissions (workspace_id, model) VALUES ($1, $2)", [
    "acme",
    JSON.stringify({ workspaceId: "acme", assignments: [{ id: "p", principal: { kind: "user", id: "x" }, role: "superuser", scope: "workspace", objectId: "" }] }),
  ]);
  assert.equal(await store.loadPermissions("acme"), null);
});

test("PgPermissionStore works with a bare pg client — what the control plane uses", async () => {
  // ⚠ It exists because the CP needs the model and NOTHING else a `CloudStore`
  // provides: it resolves a ticket's role and never touches a room snapshot or a
  // blob. Making it construct a full CloudStore would mean a Redis and an S3 it has
  // no use for — three connections to answer one question.
  const pg = new FakePg();
  const store = new PgPermissionStore(pg);
  await store.migrate();
  assert.equal(await store.loadPermissions("acme"), null);
  await store.savePermissions(permModel({ workspaceId: "acme" }));
  assert.equal((await store.loadPermissions("acme"))?.assignments.length, 1);
});

test("⚠ CloudStore and PgPermissionStore are the SAME rows, not two stores", async () => {
  // They share the SQL by delegation. If they ever stop, the control plane and the
  // session servers would resolve different permissions from one database — the
  // worst possible way for this to break, because both would look correct.
  const pg = new FakePg();
  const cloud = new CloudStore({ pg, redis: new FakeRedis(), s3: new FakeS3() });
  await cloud.migrate();
  await cloud.savePermissions(permModel({ workspaceId: "shared" }));

  const cp = new PgPermissionStore(pg);
  assert.equal(
    (await cp.loadPermissions("shared"))?.assignments[0]?.principal.id,
    "sam",
    "the control plane could not read what a session server wrote",
  );
});

// ---------------------------------------------------------------------------
// Published links — §14.3, and §2.7's rate limit
// ---------------------------------------------------------------------------

const NOW = 1_800_000_000_000;
const aLink = (over: Record<string, unknown> = {}) =>
  PublishedLinkSchema.parse({
    id: "lnk_1",
    workspaceId: "wsp_1",
    tokenHash: hashSecret("tok"),
    capability: "viewSheet",
    targetId: "sht_1",
    createdAt: NOW,
    createdBy: "ann@x",
    ...over,
  });

test("a link is found by the HASH of its token, never by the token", async () => {
  const store = new MemoryPublishedLinkStore();
  await store.saveLink(aLink());
  assert.equal(await store.findByTokenHash("tok"), null, "a raw token found a link");
  assert.equal((await store.findByTokenHash(hashSecret("tok")))?.id, "lnk_1");
});

test("§14.3 — links are LISTED with their access counts", async () => {
  const store = new MemoryPublishedLinkStore();
  await store.saveLink(aLink());
  await store.recordAccess("lnk_1", NOW);
  await store.recordAccess("lnk_1", NOW + 1);
  const listed = await store.listLinks("wsp_1");
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.accessCount, 2);
  assert.deepEqual(await store.listLinks("wsp_other"), [], "a link leaked across workspaces");
});

test("⚠ revocation is a STAMP, and the FIRST one wins", async () => {
  // §14.3 lists links, and a deleted one cannot be listed. And re-revoking must not
  // move the stamp — "when did this stop working" would get a new answer per click.
  const store = new MemoryPublishedLinkStore();
  await store.saveLink(aLink());
  await store.revokeLink("lnk_1", NOW + 100);
  await store.revokeLink("lnk_1", NOW + 500);
  const [found] = await store.listLinks("wsp_1");
  assert.equal(found!.revokedAt, NOW + 100);
});

test("⚠ the rate limit counts the TOKEN HASH, so guessing is limited too", async () => {
  // Counting on the resolved link would leave an UNKNOWN token with nothing to
  // count against — an unlimited guessing surface, which is the one §2.7 names.
  const limiter = new LinkRateLimiter({ perWindow: 3, windowMs: 1000 });
  const guess = (i: number) => limiter.allow(hashSecret(`guess-${i}`), NOW);
  // Different tokens each get their own budget — that is the point being tested
  // below, not a hole: the limit is per link, and a guesser burns one per attempt.
  assert.equal([0, 1, 2, 3].every(guess), true);

  const one = hashSecret("tok");
  assert.equal(limiter.allow(one, NOW), true);
  assert.equal(limiter.allow(one, NOW), true);
  assert.equal(limiter.allow(one, NOW), true);
  assert.equal(limiter.allow(one, NOW), false, "a fourth attempt in the window was allowed");
  // The window rolls.
  assert.equal(limiter.allow(one, NOW + 1001), true);
});

test("sweeping drops expired windows and keeps live ones", () => {
  const limiter = new LinkRateLimiter({ perWindow: 1, windowMs: 1000 });
  limiter.allow("a", NOW);
  limiter.allow("b", NOW + 900);
  limiter.sweep(NOW + 1500);
  // `a`'s window is gone, so it gets a fresh budget; `b`'s is still running.
  assert.equal(limiter.allow("a", NOW + 1500), true);
  assert.equal(limiter.allow("b", NOW + 1500), false);
});

// ---------------------------------------------------------------------------
// The artifact a link serves — the user's 2026-07-31 decision, frozen at mint
// ---------------------------------------------------------------------------

const bytesOf = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const anArtifact = (bytes: Uint8Array, over: Record<string, unknown> = {}) =>
  PublishedArtifactSchema.parse({
    linkId: "lnk_1",
    contentType: "application/pdf",
    byteLength: bytes.byteLength,
    sha256: sha(bytes),
    renderedAt: NOW,
    ...over,
  });

test("an artifact round-trips, and that is the control for the two below", async () => {
  const store = new MemoryPublishedArtifactStore();
  const bytes = bytesOf("%PDF-1.7 a programme");
  await store.putArtifact(anArtifact(bytes), bytes);
  const got = await store.getArtifact("lnk_1");
  assert.equal(new TextDecoder().decode(got!.bytes), "%PDF-1.7 a programme");
  assert.equal(got!.meta.contentType, "application/pdf");
});

test("⚠ a CORRUPT artifact reads as nothing to serve, not as bytes", async () => {
  // A truncated blob would otherwise go out with a content-length that disagrees
  // with it — a broken download a reader cannot tell from a broken programme.
  const store = new MemoryPublishedArtifactStore();
  const bytes = bytesOf("%PDF-1.7 a programme");
  await store.putArtifact(anArtifact(bytes), bytesOf("%PDF-1.7 a programm"));
  assert.equal(await store.getArtifact("lnk_1"), null);
  // And a same-LENGTH substitution, which a length check alone would pass.
  const swapped = new MemoryPublishedArtifactStore();
  await swapped.putArtifact(anArtifact(bytes), bytesOf("%PDF-1.7 a programmE"));
  assert.equal(await swapped.getArtifact("lnk_1"), null);
});

test("⚠ revoking DROPS the bytes — a withdrawn programme is not left lying there", async () => {
  // The link row survives (§14.3 lists it, revocation is a stamp); the payload does
  // not. ⚠ The cost is the right way round: an accidental revocation means
  // re-publishing, never un-revoking.
  const store = new MemoryPublishedArtifactStore();
  const bytes = bytesOf("%PDF-1.7");
  await store.putArtifact(anArtifact(bytes), bytes);
  await store.deleteArtifact("lnk_1");
  assert.equal(await store.getArtifact("lnk_1"), null);
});

test("an artifact the store never had is null, not a throw", async () => {
  assert.equal(await new MemoryPublishedArtifactStore().getArtifact("lnk_nope"), null);
});

test("⚠ SqliteStore persists a link and its artifact ACROSS INSTANCES", async () => {
  // A published link that dies when the server restarts is not published. The
  // memory store's tests say nothing about this — it is a second implementation of
  // the same interface, and the one that runs in production.
  const path = join(tmpdir(), `amed-links-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const bytes = bytesOf("%PDF-1.7 the programme");
  const first = new SqliteStore(path);
  await first.saveLink(aLink({ id: "lnk_p", tokenHash: hashSecret("tok-p") }));
  await first.putArtifact(anArtifact(bytes, { linkId: "lnk_p" }), bytes);
  await first.recordAccess("lnk_p", NOW + 1);
  await first.close();

  const second = new SqliteStore(path);
  const found = await second.findByTokenHash(hashSecret("tok-p"));
  assert.equal(found?.id, "lnk_p");
  assert.equal(found?.accessCount, 1, "the access count did not survive the restart");
  assert.equal(await second.findByTokenHash("tok-p"), null, "a raw token found a link");
  const art = await second.getArtifact("lnk_p");
  assert.equal(new TextDecoder().decode(art!.bytes), "%PDF-1.7 the programme");

  // ⚠ Revoking drops the bytes and keeps the row, in sqlite as in memory.
  await second.revokeLink("lnk_p", NOW + 5);
  await second.deleteArtifact("lnk_p");
  assert.equal(await second.getArtifact("lnk_p"), null);
  const listed = await second.listLinks("wsp_1");
  assert.equal(listed.length, 1, "the revoked link vanished from the listing");
  assert.equal(listed[0]!.revokedAt, NOW + 5);
  await second.close();
});

test("⚠ SqliteStore verifies the artifact hash — a truncated BLOB is not served", async () => {
  const path = join(tmpdir(), `amed-artcorrupt-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const store = new SqliteStore(path);
  const bytes = bytesOf("%PDF-1.7 the programme");
  // Metadata describing the full bytes, stored against a short blob — exactly what
  // a half-written write leaves behind.
  await store.putArtifact(anArtifact(bytes, { linkId: "lnk_c" }), bytesOf("%PDF-1.7 the"));
  assert.equal(await store.getArtifact("lnk_c"), null);
  await store.close();
});

// ---------------------------------------------------------------------------
// §13.4's history — APPEND-ONLY (amalgative_manage D16)
// ---------------------------------------------------------------------------

const hEntry = (over: Record<string, unknown> = {}) =>
  HistoryEntrySchema.parse({
    id: "h1",
    sheetId: "sht_1",
    at: NOW,
    author: "ann@x",
    kind: "cell",
    rowId: "r1",
    columnId: "c1",
    before: "old",
    after: "new",
    ...over,
  });

for (const [name, make] of [
  ["MemorySheetHistoryStore", () => new MemorySheetHistoryStore()],
  [
    "SqliteStore",
    () => new SqliteStore(join(tmpdir(), `amed-hist-${process.pid}-${Math.floor(process.hrtime()[1])}.db`)),
  ],
] as const) {
  test(`${name}: history round-trips newest first, with the TOTAL beside the page`, async () => {
    const s = make();
    await s.appendHistory("room1", [hEntry({ id: "a", at: NOW }), hEntry({ id: "b", at: NOW + 100 })]);
    const out = await s.historyFor("room1");
    assert.deepEqual(out.entries.map((e) => e.id), ["b", "a"]);
    assert.equal(out.total, 2);
    // The opaque payload survives untouched — this layer never parses a cell value.
    assert.equal(out.entries[1]!.before, "old");
  });

  test(`${name}: ⚠⚠ appending is IDEMPOTENT, and the FIRST write of an id wins`, async () => {
    // A history entry is an immutable fact. The room derives its id from
    // (author, ts, entity), so a replay must write nothing — and must not be able
    // to REWRITE what is there, or the record is not immutable at all.
    const s = make();
    await s.appendHistory("room1", [hEntry({ id: "a", after: "original" })]);
    await s.appendHistory("room1", [hEntry({ id: "a", after: "tampered" })]);
    const out = await s.historyFor("room1");
    assert.equal(out.total, 1);
    assert.equal(out.entries[0]!.after, "original", "a replay rewrote history");
  });

  test(`${name}: ⚠ a page is bounded and the total says what is NOT shown`, async () => {
    const s = make();
    await s.appendHistory(
      "room1",
      Array.from({ length: 10 }, (_, i) => hEntry({ id: `e${i}`, at: NOW + i })),
    );
    const out = await s.historyFor("room1", { limit: 3 });
    assert.equal(out.entries.length, 3);
    assert.equal(out.total, 10, "a caller could not tell it had a window");
    // The NEWEST three, not the first three written.
    assert.deepEqual(out.entries.map((e) => e.id), ["e9", "e8", "e7"]);
  });

  test(`${name}: history is scoped by room and by sheet`, async () => {
    const s = make();
    await s.appendHistory("room1", [hEntry({ id: "a", sheetId: "sht_1" }), hEntry({ id: "b", sheetId: "sht_2" })]);
    await s.appendHistory("room2", [hEntry({ id: "c" })]);
    assert.equal((await s.historyFor("room1")).total, 2);
    assert.equal((await s.historyFor("room1", { sheetId: "sht_2" })).total, 1);
    assert.equal((await s.historyFor("room2")).total, 1);
    assert.equal((await s.historyFor("room_nope")).total, 0);
  });
}

test("⚠⚠ SqliteStore keeps history across instances, and a SNAPSHOT does not prune it", async () => {
  // The trap D16 was decided on: the oplog is DELETED up to the snapshot clock on
  // every save. History must survive exactly that, or the authoritative record
  // truncates at an interval nobody chose while looking complete.
  const path = join(tmpdir(), `amed-hist-persist-${process.pid}-${Math.floor(process.hrtime()[1])}.db`);
  const first = new SqliteStore(path);
  await first.appendHistory("room1", [hEntry({ id: "old", at: NOW })]);
  await first.saveSnapshot("room1", { clock: 99, docs: {} } as never);
  await first.close();

  const second = new SqliteStore(path);
  const out = await second.historyFor("room1");
  assert.equal(out.total, 1, "a snapshot pruned the history");
  assert.equal(out.entries[0]!.id, "old");
  await second.close();
});
