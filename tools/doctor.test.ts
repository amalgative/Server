import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStore } from "@amalgative/storage";
import { runBackup, runDoctor, runRestore } from "./doctor.mjs";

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
