import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TARGETS, bundleServer, renderHomebrewFormula, renderScoopManifest } from "./package-server.mjs";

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

test("renderHomebrewFormula and renderScoopManifest emit valid platform manifests", () => {
  const sums = {
    "amalgative-server-0.2.10-macos-arm64.zip": "aaaa",
    "amalgative-server-0.2.10-macos-x64.zip": "bbbb",
    "amalgative-server-0.2.10-linux-arm64.zip": "cccc",
    "amalgative-server-0.2.10-linux-x64.zip": "dddd",
    "amalgative-server-0.2.10-windows-x64.zip": "eeee",
    "amalgative-server-0.2.10-windows-arm64.zip": "ffff",
  };
  const rb = renderHomebrewFormula("0.2.10", sums);
  assert.match(rb, /class AmalgativeServer < Formula/);
  assert.match(rb, /sha256 "aaaa"/);
  assert.match(rb, /sha256 "dddd"/);
  assert.match(rb, /doctor\.sh/);

  const scoop = JSON.parse(renderScoopManifest("0.2.10", sums));
  assert.equal(scoop.version, "0.2.10");
  assert.equal(scoop.architecture["64bit"].hash, "eeee");
  assert.equal(scoop.architecture.arm64.hash, "ffff");
  assert.deepEqual(scoop.persist, ["data", "server.env"]);
});
