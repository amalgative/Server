import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CloudStore,
  FakePg,
  FakeRedis,
  FakeS3,
  MemoryBlobStore,
  SqliteStore,
  blobStoreFromS3,
  type S3Like,
} from "../src/index.ts";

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
