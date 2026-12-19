import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROTOCOL_VERSION, SCHEMA_VERSION, SHEET_SCHEMA_VERSION } from "@amalgative/protocol";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
// @ts-expect-error JS CLI module without .d.ts
import { runBackup, runDoctor, runGcBlobs, runOffloadBlobs } from "../../../tools/doctor.mjs";

test("1.0 freeze contract: protocol versions, /info payload, and OpenAPI coverage", async () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.equal(SCHEMA_VERSION, "1.0.0");
  assert.equal(SHEET_SCHEMA_VERSION, "1.4.0");

  const dir = mkdtempSync(join(tmpdir(), "amed-freeze-info-"));
  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: dir,
      AMED_ADMIN_TOKEN: "freeze-admin-token",
      AMED_DEV: "1",
    }),
  );
  try {
    const base = server.url.replace(/^ws/, "http");
    const info = (await (await fetch(`${base}/info`)).json()) as Record<string, unknown>;
    assert.equal(info.license, "Apache-2.0");
    assert.equal(typeof info.version, "string");
    assert.equal(typeof info.connectUri, "string");
    assert.ok(String(info.connectUri).startsWith("amalgative://connect?"));
    assert.deepEqual(info.resumableUploads && typeof info.resumableUploads, "object");
    assert.deepEqual(info.signRequests, { enabled: true });
    const schemas = info.schemas as Record<string, string>;
    assert.equal(schemas.redline, SCHEMA_VERSION);
    assert.equal(schemas.sequence, SHEET_SCHEMA_VERSION);

    const spec = readFileSync(resolve(import.meta.dirname, "../../../docs/openapi.yaml"), "utf8");
    for (const path of [
      "/health:",
      "/info:",
      "/uploads:",
      "/sign-requests:",
      "/huddles:",
      "/planrooms:",
      "/draft-spaces:",
      "/admin/state:",
      "/admin/blobs/gc:",
    ]) {
      assert.ok(spec.includes(path), `openapi.yaml missing core endpoint ${path}`);
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("1.0 freeze contract: SQLite migration, reopen, doctor, backup/verify, offload, and GC durability", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-freeze-db-"));
  const blobDir = join(dir, "blobs");
  const dbPath = join(dir, "rooms.db");
  const backupPath = join(dir, "snap.sqlite");

  try {
    // 1. Write mixed inline + signRequest + room state
    const store1 = new SqliteStore(dbPath);
    await store1.saveSnapshot("sheet:w1", {
      room: "sheet:w1",
      clock: 1,
      markups: {},
      layers: {},
    });
    await store1.putBlob("inline/keep-me", new Uint8Array([1, 2, 3, 4]));
    store1.saveSignRequest({
      id: "sr_freeze_1",
      ownerKeyHash: "hash1",
      envelopeJson: JSON.stringify({ schemaVersion: 1, id: "sr_freeze_1", status: "sent" }),
      metaJson: "{}",
      status: "sent",
      createdAt: 1000,
      updatedAt: 1000,
    });
    await store1.close();

    // 2. Reopen with external blobDir and verify persistence
    const store2 = new SqliteStore(dbPath, { blobDir });
    const loadedRoom = await store2.loadSnapshot("sheet:w1");
    assert.equal(loadedRoom?.clock, 1);
    assert.equal(store2.getSignRequest("sr_freeze_1")?.status, "sent");
    assert.deepEqual(await store2.getBlob("inline/keep-me"), new Uint8Array([1, 2, 3, 4]));
    await store2.close();

    // 3. Doctor + backup + verify
    const docReport = runDoctor({ dataDir: dir });
    assert.equal(docReport.ok, true);
    const bkp = runBackup({ dataDir: dir, outPath: backupPath });
    assert.ok(bkp.bytes > 0);
    const bkpDb = new DatabaseSync(backupPath, { readOnly: true });
    try {
      const chk = bkpDb.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
      assert.equal(chk.integrity_check, "ok");
    } finally {
      bkpDb.close();
    }

    // 4. Offload inline blobs & GC an old orphan blob
    const offloaded = await runOffloadBlobs({ dataDir: dir, blobDir });
    assert.equal(offloaded.migratedCount, 1);

    const orphan = join(blobDir, `${"f".repeat(64)}.blob`);
    writeFileSync(orphan, new Uint8Array([9, 9]));
    const gcDry = await runGcBlobs({ dataDir: dir, blobDir, dryRun: true, minAgeMs: 0 });
    assert.ok(gcDry.orphanCount >= 1);
    const gcLive = await runGcBlobs({ dataDir: dir, blobDir, dryRun: false, minAgeMs: 0 });
    assert.ok(gcLive.orphanCount >= 1);

    // 5. Confirm all records remain intact after offload + GC
    const store3 = new SqliteStore(dbPath, { blobDir });
    assert.deepEqual(await store3.getBlob("inline/keep-me"), new Uint8Array([1, 2, 3, 4]));
    assert.equal(store3.getSignRequest("sr_freeze_1")?.status, "sent");
    await store3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
