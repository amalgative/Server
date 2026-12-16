import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnvContent, generateAdminToken, generateHostCode, writeEnvFile } from "./setup.mjs";

test("setup helpers generate well-formed tokens and env content", () => {
  const tok = generateAdminToken();
  assert.match(tok, /^[0-9a-f]{64}$/);
  const code = generateHostCode();
  assert.match(code, /^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/);

  const txt = buildEnvContent({
    port: 9001,
    dataDir: "/srv/amed",
    publicUrl: "https://collab.example.com",
    authMode: "required",
    pkiRelay: true,
    withHostCode: true,
    auditRetentionDays: 30,
  });
  assert.match(txt, /AMED_SERVER_PORT=9001/);
  assert.match(txt, /AMED_DATA_DIR=\/srv\/amed/);
  assert.match(txt, /AMED_PUBLIC_URL=https:\/\/collab\.example\.com/);
  assert.match(txt, /AMED_AUTH_MODE=required/);
  assert.match(txt, /AMED_PKI_RELAY=1/);
  assert.match(txt, /AMED_AUDIT_RETENTION_DAYS=30/);
});

test("writeEnvFile writes mode 0600 and refuses overwrite unless --force", () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-setup-test-"));
  try {
    const envPath = join(dir, "server.env");
    const first = writeEnvFile(envPath, { port: 8788, withHostCode: true });
    const raw = readFileSync(first.path, "utf8");
    assert.ok(raw.includes(`AMED_ADMIN_TOKEN=${first.adminToken}`));
    assert.equal(statSync(envPath).mode & 0o777, 0o600);

    assert.throws(() => writeEnvFile(envPath, { port: 8788 }), /refusing to overwrite/);
    const second = writeEnvFile(envPath, { port: 8799, force: true });
    assert.ok(readFileSync(second.path, "utf8").includes("AMED_SERVER_PORT=8799"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
