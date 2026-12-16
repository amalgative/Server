/**
 * Amalgative Server Operations CLI (`tools/doctor.mjs`).
 *
 * Commands:
 *   node tools/doctor.mjs [check]              # verify Node version, env (redacted), and SQLite integrity
 *   node tools/doctor.mjs backup <out.sqlite>  # write a consistent hot snapshot via SQLite VACUUM INTO
 *   node tools/doctor.mjs restore <in.sqlite>  # integrity-check <in.sqlite>, archive old DB, restore cleanly
 */

import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseMailSettings, mailStatusLine } from "../apps/self-hosted/src/mail.ts";

const TABLE_LIST = ["rooms", "huddles", "planrooms", "draft_spaces", "auth_sessions", "audit_log", "webhooks"];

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

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);

if (invokedDirectly) {
  const cmd = process.argv[2] || "check";
  const dataDir = process.env.AMED_DATA_DIR || "./data";
  try {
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
      const outPath = process.argv[3];
      if (!outPath) throw new Error("Usage: node tools/doctor.mjs backup <out.sqlite>");
      const r = runBackup({ dataDir, outPath });
      console.log(`Backup written: ${r.outPath} (${r.bytes} bytes)`);
    } else if (cmd === "restore") {
      const fromPath = process.argv[3];
      if (!fromPath) throw new Error("Usage: node tools/doctor.mjs restore <in.sqlite>");
      const r = runRestore({ dataDir, fromPath });
      console.log(`Restored ${r.dbPath} (${r.bytes} bytes)${r.archivedPrevious ? ` — previous DB saved at ${r.archivedPrevious}` : ""}`);
    } else {
      throw new Error(`Unknown command "${cmd}". Expected check | backup | restore.`);
    }
  } catch (e) {
    console.error(`ERROR: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
