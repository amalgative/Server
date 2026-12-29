import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "@amalgative/storage";
import { runBackup, runDoctor, runOffloadBlobs, runRestore } from "./doctor.mjs";

test("runDoctor reports integrity and row counts while redacting secrets", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-doctor-"));
  const store = new SqliteStore(join(dataDir, "rooms.db"));
  store.upsertMember("doc@firm.example", "owner");
  void store.close();

  try {
    const res = runDoctor({
      dataDir,
      env: {
        AMED_ADMIN_TOKEN: "super-secret-admin-tok",
        AMED_SMTP_URL: "smtps://mailer:super-secret-smtp-pass@smtp.firm.example:465",
        AMED_MAIL_FROM: '"Amalgative" <noreply@firm.example>',
        AMED_PUBLIC_URL: "https://collab.firm.example",
      },
    });
    assert.equal(res.ok, true);
    const joined = JSON.stringify(res);
    assert.equal(joined.includes("super-secret-admin-tok"), false, "admin token must never appear");
    assert.equal(joined.includes("super-secret-smtp-pass"), false, "SMTP password must never appear");
    assert.ok(res.checks.some((c) => c.name === "sqlite" && c.ok && c.detail.includes("integrity_check=ok")));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runBackup and runRestore round-trip cleanly and reject corrupt backup files", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-restore-"));
  const outDir = mkdtempSync(join(tmpdir(), "amed-bak-"));
  try {
    const store = new SqliteStore(join(dataDir, "rooms.db"));
    store.upsertMember("bak@firm.example", "editor");
    void store.close();

    const bakPath = join(outDir, "snap.sqlite");
    const bak = runBackup({ dataDir, outPath: bakPath });
    assert.ok(bak.bytes > 0 && existsSync(bakPath));

    // Mutate DB then restore snapshot
    const store2 = new SqliteStore(join(dataDir, "rooms.db"));
    store2.removeMember("bak@firm.example");
    void store2.close();

    const restored = runRestore({ dataDir, fromPath: bakPath });
    assert.ok(restored.archivedPrevious && existsSync(restored.archivedPrevious));

    const store3 = new SqliteStore(join(dataDir, "rooms.db"));
    assert.equal(store3.getMember("bak@firm.example")?.role, "editor");
    void store3.close();

    // Corrupt file must be refused before modifying rooms.db
    const badPath = join(outDir, "bad.sqlite");
    writeFileSync(badPath, "not a sqlite database");
    assert.throws(() => runRestore({ dataDir, fromPath: badPath }));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("runOffloadBlobs migrates inline SQLite blobs to external DiskBlobStore and shrinks rooms.db", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-offload-db-"));
  const blobDir = mkdtempSync(join(tmpdir(), "amed-offload-blobs-"));
  const dbPath = join(dataDir, "rooms.db");
  const blobA = new Uint8Array(64 * 1024).fill(65);
  const blobB = new Uint8Array(64 * 1024).fill(66);

  try {
    const legacy = new SqliteStore(dbPath);
    await legacy.putBlob("pdf/a", blobA);
    await legacy.putBlob("draft-asset/b", blobB);
    assert.equal(legacy.blobStats().inlineCount, 2);
    await legacy.close();

    const dry = await runOffloadBlobs({ dataDir, blobDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.migratedCount, 2);
    assert.equal(dry.remainingInlineCount, 2);

    const done = await runOffloadBlobs({ dataDir, blobDir });
    assert.equal(done.dryRun, false);
    assert.equal(done.migratedCount, 2);
    assert.equal(done.remainingInlineCount, 0);
    assert.ok(done.afterDbBytes < done.beforeDbBytes, `expected vacuumed DB to shrink (${done.beforeDbBytes} -> ${done.afterDbBytes})`);

    const reopened = new SqliteStore(dbPath, { blobDir });
    try {
      assert.equal(reopened.blobStats().inlineCount, 0);
      assert.equal(reopened.blobStats().externalCount, 2);
      assert.deepEqual(await reopened.getBlob("pdf/a"), blobA);
      assert.deepEqual(await reopened.getBlob("draft-asset/b"), blobB);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(blobDir, { recursive: true, force: true });
  }
});

test("runDoctor reports Record portal link counts and flags missing Record blobs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-doctor-rec-"));
  const dbPath = join(dataDir, "rooms.db");
  try {
    const store = new SqliteStore(dbPath);
    store.createRecordPortalLink({
      id: "rpl_active",
      workspace: "ws-1",
      job: "j-1",
      binding: "owner-1",
      tokenHash: "hash_active",
      expires: "2099-12-31",
      revoked: null,
      created: "2026-01-01",
    });
    store.createRecordPortalLink({
      id: "rpl_expired",
      workspace: "ws-1",
      job: "j-1",
      binding: "sub-1",
      tokenHash: "hash_expired",
      expires: "2020-01-01",
      revoked: null,
      created: "2020-01-01",
    });
    store.createRecordPortalLink({
      id: "rpl_revoked",
      workspace: "ws-1",
      job: "j-1",
      binding: "sub-2",
      tokenHash: "hash_revoked",
      expires: "2099-12-31",
      revoked: "2026-01-02",
      created: "2026-01-01",
    });
    await store.putBlob("record/ws-1/present", new Uint8Array([1, 2, 3]));
    store.upsertRecordBlobMeta({
      workspace: "ws-1",
      id: "present",
      blobKey: "record/ws-1/present",
      contentType: "application/pdf",
      hint: "present.pdf",
      sizeBytes: 3,
      sha256: "a".repeat(64),
      createdAt: Date.now(),
    });
    await store.close();

    const okReport = runDoctor({ dataDir });
    assert.equal(okReport.ok, true);
    const recOk = okReport.checks.find((c) => c.name === "record");
    assert.ok(recOk && recOk.ok, "expected record check to pass");
    assert.match(recOk.detail, /active=1 expired=1 revoked=1/);
    assert.match(recOk.detail, /checked=1 missing=0/);
    assert.equal(okReport.counts.record_portal_links, 3);

    const store2 = new SqliteStore(dbPath);
    store2.upsertRecordBlobMeta({
      workspace: "ws-1",
      id: "orphan",
      blobKey: "record/ws-1/orphan",
      contentType: "application/pdf",
      hint: "orphan.pdf",
      sizeBytes: 10,
      sha256: "b".repeat(64),
      createdAt: Date.now(),
    });
    await store2.close();

    const badReport = runDoctor({ dataDir });
    assert.equal(badReport.ok, false);
    const recBad = badReport.checks.find((c) => c.name === "record");
    assert.ok(recBad && !recBad.ok, "expected missing blob to fail record check");
    assert.match(recBad.detail, /checked=2 missing=1/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
