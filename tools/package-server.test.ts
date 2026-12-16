import { test } from "node:test";
import assert from "node:assert/strict";
import { TARGETS } from "./package-server.mjs";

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
