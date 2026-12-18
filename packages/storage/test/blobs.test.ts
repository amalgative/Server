import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CloudStore,
  DiskBlobStore,
  FakePg,
  FakeRedis,
  FakeS3,
  MemoryBlobStore,
  SqliteStore,
  blobStoreFromS3,
  type S3Like,
} from "../src/index.ts";
import { createHash } from "node:crypto";

test("MemoryBlobStore supports put, get, head, delete and isolates buffers", async () => {
  const store = new MemoryBlobStore();
  const payload = new Uint8Array([1, 2, 3, 4]);
  await store.put("doc/a.pdf", payload, { contentType: "application/pdf" });
  payload[0] = 99;

  const got = await store.get("doc/a.pdf");
  assert.deepEqual(got, new Uint8Array([1, 2, 3, 4]));
  if (got) got[1] = 88;
  assert.deepEqual(await store.get("doc/a.pdf"), new Uint8Array([1, 2, 3, 4]));

  const meta = await store.head("doc/a.pdf");
  assert.ok(meta);
  assert.equal(meta.size, 4);
  assert.equal(meta.contentType, "application/pdf");
  assert.ok(meta.etag && meta.etag.length === 64);

  assert.equal(await store.delete("doc/a.pdf"), true);
  assert.equal(await store.delete("doc/a.pdf"), false);
  assert.equal(await store.head("doc/a.pdf"), null);
  assert.equal(await store.get("doc/a.pdf"), null);
});

test("SqliteStore.asBlobStore implements BlobStore over blobs table", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-blobs-"));
  const store = new SqliteStore(join(dir, "rooms.db"));
  try {
    const blobs = store.asBlobStore();
    await blobs.put("k1", new Uint8Array([10, 20, 30]));
    const meta = await blobs.head("k1");
    assert.ok(meta);
    assert.equal(meta.size, 3);
    assert.ok(meta.etag && meta.etag.length === 64);
    assert.deepEqual(await blobs.get("k1"), new Uint8Array([10, 20, 30]));
    assert.equal(await blobs.delete("k1"), true);
    assert.equal(await blobs.head("k1"), null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CloudStore and FakeS3 support headBlob/deleteBlob and fallback for minimal S3Like", async () => {
  const cloud = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await cloud.putBlob("pdf/1", new Uint8Array([7, 8]));
  assert.equal((await cloud.headBlob("pdf/1"))?.size, 2);
  assert.equal(await cloud.deleteBlob("pdf/1"), true);
  assert.equal(await cloud.headBlob("pdf/1"), null);

  const mem = new Map<string, Uint8Array>();
  const minimalS3: S3Like = {
    async put(k, b) {
      mem.set(k, b);
    },
    async get(k) {
      return mem.get(k) ?? null;
    },
  };
  const adapted = blobStoreFromS3(minimalS3);
  await adapted.put("x", new Uint8Array([42]));
  assert.equal((await adapted.head("x"))?.size, 1);
  assert.equal(await adapted.delete("x"), false);
});

test("DiskBlobStore and SqliteStore({ blobDir }) offload blobs cleanly and read legacy inline rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-diskblobs-"));
  const blobDir = join(dir, "blobs");
  const disk = new DiskBlobStore(blobDir);
  await disk.put("../traversal/ok.pdf", new Uint8Array([5, 6, 7]));
  assert.deepEqual(await disk.get("../traversal/ok.pdf"), new Uint8Array([5, 6, 7]));
  assert.equal((await disk.head("../traversal/ok.pdf"))?.size, 3);
  assert.equal(await disk.delete("../traversal/ok.pdf"), true);
  assert.equal(await disk.get("../traversal/ok.pdf"), null);

  // Seed legacy inline blob first, then reopen with blobDir enabled
  const dbPath = join(dir, "rooms.db");
  const legacyStore = new SqliteStore(dbPath);
  await legacyStore.putBlob("legacy/inline", new Uint8Array([1, 2, 3]));
  assert.equal(legacyStore.blobStats().inlineCount, 1);
  await legacyStore.close();

  const extStore = new SqliteStore(dbPath, { blobDir });
  try {
    // Seamless read-through of legacy inline row
    assert.deepEqual(await extStore.getBlob("legacy/inline"), new Uint8Array([1, 2, 3]));

    // New Draft Space asset & Huddle doc blobs go to disk, keeping SQLite inline count untouched
    const pdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
    const pdfHash = createHash("sha256").update(pdf).digest("hex");
    await extStore.createHuddle({
      id: "hud-aaaaaaaaaaaaaaaa",
      title: "Offload Review",
      host: "host@firm.example",
      hostKeyHash: "hkh",
      codeHash: "ch",
      codeLookup: "cl",
      mode: "open",
      openRole: "markup",
      state: "open",
      round: 0,
      retentionDays: 30,
      createdAt: 10,
      updatedAt: 10,
    });
    const added = await extStore.addHuddleDocument(
      {
        huddleId: "hud-aaaaaaaaaaaaaaaa",
        docId: "doc-111122223333",
        name: "sheet.pdf",
        pdfHash,
        bytes: pdf.byteLength,
        status: "open",
        addedBy: "host@firm.example",
        addedAt: 11,
      },
      pdf,
    );
    assert.equal(added.ok, true);
    assert.equal(extStore.blobStats().inlineCount, 1);
    assert.equal(extStore.blobStats().externalCount, 1);
    assert.equal(extStore.blobStats().externalBytes, pdf.byteLength);

    await extStore.putDraftSpaceAsset(
      {
        spaceId: "dr-1111222233334444",
        assetId: "ast-111122223333",
        name: "xref.dwg",
        contentType: "application/octet-stream",
        sha256: createHash("sha256").update(new Uint8Array([9, 9])).digest("hex"),
        bytes: 2,
        uploadedBy: "host@firm.example",
        uploadedAt: 12,
      },
      new Uint8Array([9, 9]),
    );
    assert.equal(extStore.blobStats().externalCount, 2);

    // Writing a legacy key migrates it to external disk
    await extStore.putBlob("legacy/inline", new Uint8Array([1, 2, 3, 4]));
    assert.equal(extStore.blobStats().inlineCount, 0);
    assert.equal(extStore.blobStats().externalCount, 3);

    await extStore.deleteHuddle("hud-aaaaaaaaaaaaaaaa");
    assert.equal(extStore.blobStats().externalCount, 2);

    // GC removes old orphaned .blob and .tmp files while preserving live blobs and recent temps
    const orphanBlob = join(blobDir, "ff", `${"f".repeat(64)}.blob`);
    const oldTmp = join(blobDir, "ff", `${"e".repeat(64)}.blob.1.abcd.tmp`);
    const freshTmp = join(blobDir, "ff", `${"d".repeat(64)}.blob.2.ef01.tmp`);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(blobDir, "ff"), { recursive: true });
    writeFileSync(orphanBlob, new Uint8Array([1, 2, 3, 4, 5]));
    writeFileSync(oldTmp, new Uint8Array([6, 7, 8]));
    writeFileSync(freshTmp, new Uint8Array([9]));
    const past = new Date(Date.now() - 120_000);
    utimesSync(orphanBlob, past, past);
    utimesSync(oldTmp, past, past);

    const dry = extStore.gcExternalBlobs({ dryRun: true });
    assert.equal(dry.orphanCount, 2);
    assert.equal(dry.reclaimedBytes, 8);

    const real = extStore.gcExternalBlobs({ dryRun: false });
    assert.equal(real.orphanCount, 2);
    assert.equal(real.reclaimedBytes, 8);
    assert.equal(extStore.blobStats().externalCount, 2);
    assert.deepEqual(await extStore.getBlob("legacy/inline"), new Uint8Array([1, 2, 3, 4]));
  } finally {
    await extStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
