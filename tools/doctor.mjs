/**
 * Amalgative Server Operations CLI (`tools/doctor.mjs`).
 *
 * Commands:
 *   node tools/doctor.mjs [check]                       # verify Node version, env (redacted), and SQLite integrity
 *   node tools/doctor.mjs backup <out.sqlite>           # write a consistent hot snapshot via SQLite VACUUM INTO
 *   node tools/doctor.mjs restore <in.sqlite>           # integrity-check <in.sqlite>, archive old DB, restore cleanly
 *   node tools/doctor.mjs offload-blobs <blobDir>       # move inline SQLite blobs into AMED_BLOB_DIR and VACUUM
 */

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteStore } from "@amalgative/storage";
import { parseMailSettings, mailStatusLine } from "../apps/self-hosted/src/mail.ts";

const TABLE_LIST = [
  "rooms",
  "huddles",
  "planrooms",
  "draft_spaces",
  "record_events",
  "record_blobs",
  "record_portal_links",
  "blobs",
  "blob_external",
  "auth_sessions",
  "audit_log",
  "webhooks",
];

export function runDoctor({ dataDir, env = process.env } = {}) {
  const dir = resolve(dataDir || env.AMED_DATA_DIR || "./data");
  const dbPath = join(dir, "rooms.db");
  const checks = [];
  let ok = true;

  const [maj, min] = process.versions.node.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const nodeOk = maj > 22 || (maj === 22 && min >= 6);
  checks.push({ name: "node", ok: nodeOk, detail: `Node ${process.versions.node} (requires >=22.6)` });
  if (!nodeOk) ok = false;

  const mail = parseMailSettings({
    smtpUrl: env.AMED_SMTP_URL,
    mailFrom: env.AMED_MAIL_FROM,
    publicUrl: env.AMED_PUBLIC_URL,
  });
  if (!mail.ok) {
    ok = false;
    checks.push({ name: "email", ok: false, detail: mail.errors.join("; ") });
  } else {
    checks.push({ name: "email", ok: true, detail: mailStatusLine(mail.config) });
  }

  checks.push({
    name: "admin_token",
    ok: true,
    detail: env.AMED_ADMIN_TOKEN ? "configured ([redacted])" : "unset (/admin mutations disabled)",
  });

  const configuredBlobDir = (env.AMED_BLOB_DIR || "").trim();
  checks.push({
    name: "blob_storage",
    ok: true,
    detail: configuredBlobDir ? `external (${resolve(configuredBlobDir)})` : "sqlite inline (rooms.db)",
  });

  const dbExists = existsSync(dbPath);
  const counts = {};
  if (!dbExists) {
    checks.push({ name: "sqlite", ok: true, detail: `${dbPath} does not exist yet (fresh dataDir)` });
  } else {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const res = db.prepare("PRAGMA integrity_check").get();
      const verdict = res ? Object.values(res)[0] : "unknown";
      const intOk = verdict === "ok";
      if (!intOk) ok = false;
      const existingTables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name),
      );
      for (const tbl of TABLE_LIST) {
        if (existingTables.has(tbl)) {
          const row = db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get();
          counts[tbl] = Number(row.n);
        }
      }
      const bytes = statSync(dbPath).size;
      checks.push({
        name: "sqlite",
        ok: intOk,
        detail: `${dbPath} (${bytes} B) PRAGMA integrity_check=${verdict}`,
      });

      if (existingTables.has("record_portal_links") || existingTables.has("record_blobs")) {
        const today = new Date().toISOString().slice(0, 10);
        let activeLinks = 0;
        let expiredLinks = 0;
        let revokedLinks = 0;
        if (existingTables.has("record_portal_links")) {
          const linkRows = db.prepare("SELECT expires, revoked FROM record_portal_links").all();
          for (const row of linkRows) {
            if (row.revoked !== null && row.revoked !== undefined) revokedLinks++;
            else if (String(row.expires) < today) expiredLinks++;
            else activeLinks++;
          }
        }
        let missingBlobs = 0;
        let checkedBlobs = 0;
        if (existingTables.has("record_blobs")) {
          const blobRows = db.prepare("SELECT blob_key FROM record_blobs").all();
          checkedBlobs = blobRows.length;
          const hasInline = existingTables.has("blobs");
          const hasExternal = existingTables.has("blob_external");
          const checkInline = hasInline ? db.prepare("SELECT 1 FROM blobs WHERE key = ?") : null;
          const checkExternal = hasExternal ? db.prepare("SELECT 1 FROM blob_external WHERE key = ?") : null;
          for (const row of blobRows) {
            const key = String(row.blob_key);
            const found = (checkInline && checkInline.get(key)) || (checkExternal && checkExternal.get(key));
            if (!found) missingBlobs++;
          }
        }
        const recordOk = missingBlobs === 0;
        if (!recordOk) ok = false;
        checks.push({
          name: "record",
          ok: recordOk,
          detail: `portal_links active=${activeLinks} expired=${expiredLinks} revoked=${revokedLinks}; record_blobs checked=${checkedBlobs} missing=${missingBlobs}`,
        });
      }
    } catch (e) {
      ok = false;
      checks.push({ name: "sqlite", ok: false, detail: e instanceof Error ? e.message : String(e) });
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }

  return { ok, dataDir: dir, dbPath, checks, counts };
}

export function runBackup({ dataDir, outPath }) {
  const dir = resolve(dataDir || process.env.AMED_DATA_DIR || "./data");
  const dbPath = join(dir, "rooms.db");
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found at ${dbPath}`);
  }
  const dest = resolve(outPath);
  mkdirSync(dirname(dest), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const escaped = dest.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
  return { outPath: dest, bytes: statSync(dest).size };
}

export function runRestore({ dataDir, fromPath }) {
  const src = resolve(fromPath);
  if (!existsSync(src)) throw new Error(`Backup file not found: ${src}`);

  // Integrity check source backup BEFORE touching live rooms.db
  let probe;
  try {
    probe = new DatabaseSync(src, { readOnly: true });
    const res = probe.prepare("PRAGMA integrity_check").get();
    const verdict = res ? Object.values(res)[0] : "invalid";
    if (verdict !== "ok") throw new Error(`integrity check returned "${verdict}"`);
    const tables = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rooms'")
      .all();
    if (tables.length === 0) throw new Error("missing 'rooms' table — not an Amalgative Server backup");
  } finally {
    try {
      probe?.close();
    } catch {
      /* ignore */
    }
  }

  const dir = resolve(dataDir || process.env.AMED_DATA_DIR || "./data");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "rooms.db");
  let archivedPrevious = null;
  if (existsSync(dbPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    archivedPrevious = `${dbPath}.pre-restore-${stamp}`;
    copyFileSync(dbPath, archivedPrevious);
  }
  for (const suffix of ["-wal", "-shm"]) {
    const p = `${dbPath}${suffix}`;
    if (existsSync(p)) rmSync(p, { force: true });
  }
  copyFileSync(src, dbPath);
  return { dbPath, archivedPrevious, bytes: statSync(dbPath).size };
}

export async function runOffloadBlobs({
  dataDir,
  blobDir,
  dryRun = false,
  vacuum = true,
  env = process.env,
} = {}) {
  const dir = resolve(dataDir || env.AMED_DATA_DIR || "./data");
  const rawBlobDir = (blobDir || env.AMED_BLOB_DIR || "").trim();
  if (!rawBlobDir) {
    throw new Error("Target blob directory required (--blob-dir <dir> or AMED_BLOB_DIR)");
  }
  const resolvedBlobDir = resolve(rawBlobDir);
  const dbPath = join(dir, "rooms.db");
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found at ${dbPath}`);
  }

  const beforeDbBytes = statSync(dbPath).size;
  const store = new SqliteStore(dbPath, { blobDir: resolvedBlobDir });
  let result;
  try {
    result = store.offloadInlineBlobs({ dryRun, vacuum });
  } finally {
    await store.close();
  }
  const afterDbBytes = statSync(dbPath).size;
  return {
    dbPath,
    blobDir: resolvedBlobDir,
    beforeDbBytes,
    afterDbBytes,
    ...result,
  };
}

export async function runGcBlobs({ dataDir, blobDir, dryRun = false, minAgeMs = 60_000 } = {}) {
  const dir = resolve(dataDir || process.env.AMED_DATA_DIR || "./data");
  const rawBlobDir = (blobDir || process.env.AMED_BLOB_DIR || "").trim();
  if (!rawBlobDir) {
    throw new Error("Usage: node tools/doctor.mjs gc-blobs <blobDir> [--data-dir <dir>] [--dry-run]");
  }
  const resolvedBlobDir = resolve(rawBlobDir);
  const dbPath = join(dir, "rooms.db");
  if (!existsSync(dbPath)) {
    throw new Error(`Database not found at ${dbPath}`);
  }
  const store = new SqliteStore(dbPath, { blobDir: resolvedBlobDir });
  try {
    const result = store.gcExternalBlobs({ dryRun, minAgeMs });
    return { dbPath, blobDir: resolvedBlobDir, ...result };
  } finally {
    await store.close();
  }
}

function parseDoctorArgs(argv) {
  let cmd = "check";
  const flags = { dryRun: false };
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      flags.dryRun = true;
    } else if (a.startsWith("--data-dir=")) {
      flags.dataDir = a.slice("--data-dir=".length);
    } else if (a === "--data-dir" && argv[i + 1]) {
      flags.dataDir = argv[++i];
    } else if (a.startsWith("--blob-dir=")) {
      flags.blobDir = a.slice("--blob-dir=".length);
    } else if (a === "--blob-dir" && argv[i + 1]) {
      flags.blobDir = argv[++i];
    } else if (a.startsWith("--out=")) {
      flags.out = a.slice("--out=".length);
    } else if (a === "--out" && argv[i + 1]) {
      flags.out = argv[++i];
    } else if (a.startsWith("--from=")) {
      flags.from = a.slice("--from=".length);
    } else if (a === "--from" && argv[i + 1]) {
      flags.from = argv[++i];
    } else if (!a.startsWith("--")) {
      positionals.push(a);
    } else {
      throw new Error(`Unknown flag "${a}"`);
    }
  }

  if (positionals.length > 0) cmd = positionals.shift();
  return { cmd, flags, positionals };
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (invokedDirectly) {
  try {
    const { cmd, flags, positionals } = parseDoctorArgs(process.argv.slice(2));
    const dataDir = flags.dataDir || process.env.AMED_DATA_DIR || "./data";
    if (cmd === "check") {
      const r = runDoctor({ dataDir, env: process.env });
      for (const c of r.checks) {
        console.log(`${c.ok ? "OK  " : "FAIL"} [${c.name}] ${c.detail}`);
      }
      if (Object.keys(r.counts).length > 0) {
        console.log(`ROWS ${Object.entries(r.counts).map(([k, v]) => `${k}=${v}`).join(" ")}`);
      }
      process.exit(r.ok ? 0 : 1);
    } else if (cmd === "backup") {
      const outPath = flags.out || positionals[0];
      if (!outPath) throw new Error("Usage: node tools/doctor.mjs backup <out.sqlite> [--data-dir <dir>]");
      const r = runBackup({ dataDir, outPath });
      console.log(`Backup written: ${r.outPath} (${r.bytes} bytes)`);
    } else if (cmd === "restore") {
      const fromPath = flags.from || positionals[0];
      if (!fromPath) throw new Error("Usage: node tools/doctor.mjs restore <in.sqlite> [--data-dir <dir>]");
      const r = runRestore({ dataDir, fromPath });
      console.log(`Restored ${r.dbPath} (${r.bytes} bytes)${r.archivedPrevious ? ` — previous DB saved at ${r.archivedPrevious}` : ""}`);
    } else if (cmd === "offload-blobs") {
      const blobDir = flags.blobDir || positionals[0] || process.env.AMED_BLOB_DIR;
      const r = await runOffloadBlobs({ dataDir, blobDir, dryRun: flags.dryRun });
      if (r.dryRun) {
        console.log(`DRY RUN: ${r.migratedCount} inline blob(s) (${r.migratedBytes} bytes) would move to ${r.blobDir}`);
      } else {
        console.log(
          `Offloaded ${r.migratedCount} inline blob(s) (${r.migratedBytes} bytes) to ${r.blobDir}; rooms.db ${r.beforeDbBytes} -> ${r.afterDbBytes} bytes`,
        );
      }
    } else if (cmd === "gc-blobs") {
      const blobDir = flags.blobDir || positionals[0] || process.env.AMED_BLOB_DIR;
      const r = await runGcBlobs({ dataDir, blobDir, dryRun: flags.dryRun });
      console.log(
        `${r.dryRun ? "DRY RUN: " : ""}GC scanned ${r.scannedFiles} file(s) in ${r.blobDir}; ${r.dryRun ? "would reclaim" : "reclaimed"} ${r.orphanCount} orphan(s) (${r.reclaimedBytes} bytes)`,
      );
    } else {
      throw new Error(`Unknown command "${cmd}". Expected check | backup | restore | offload-blobs | gc-blobs.`);
    }
  } catch (e) {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
