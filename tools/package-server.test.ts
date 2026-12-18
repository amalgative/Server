import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TARGETS, bundleServer } from "./package-server.mjs";

test("package-server declares all 6 desktop/server standalone ZIP targets", () => {
  const names = Object.keys(TARGETS);
  assert.deepEqual(names, ["windows-x64", "windows-arm64", "macos-arm64", "macos-x64", "linux-x64", "linux-arm64"]);

  const keys = new Set();
  for (const [name, t] of Object.entries(TARGETS)) {
    assert.ok(!keys.has(t.key), `duplicate target manifest key ${t.key}`);
    keys.add(t.key);
    assert.ok(t.ext === "zip" || t.ext === "tar.gz", `unexpected archive ext on ${name}: ${t.ext}`);
    assert.ok(t.bin.length > 0 && t.out.length > 0);
  }
});

test("bundleServer emits server.mjs, doctor.mjs, admin.html, and server.env.example", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-bundle-test-"));
  try {
    const out = await bundleServer(dir, { released: "2026-12-18", layout: "zip", minify: false });
    assert.ok(out.bytes > 10_000);
    assert.ok(existsSync(join(dir, "server.mjs")));
    assert.ok(existsSync(join(dir, "doctor.mjs")));
    assert.ok(existsSync(join(dir, "admin.html")));
    assert.ok(existsSync(join(dir, "server.env.example")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
