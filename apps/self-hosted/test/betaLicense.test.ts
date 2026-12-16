/**
 * Open-source Apache-2.0 policy (`license.ts`, `build.ts`):
 * - No license key required in source or packaged builds.
 * - No beta expiry or kill switch.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { BUILD_POLICY, betaStatusLine, policyFor, resolveBootLicense } from "../src/license.ts";
import { PACKAGED, SERVER_VERSION } from "../src/build.ts";
import { readFileSync } from "node:fs";

const noKey = loadConfig({});

test("source checkout runs open source with no key and no AMED_DEV", () => {
  assert.equal(PACKAGED, null);
  assert.deepEqual(BUILD_POLICY, { kind: "open" });
  const e = resolveBootLicense(noKey);
  assert.equal(e.tier, "license");
  assert.equal(e.exp, null);
  assert.equal(e.subject, "self-hosted");
  assert.equal(betaStatusLine(BUILD_POLICY), null);
});

test("the version has ONE source: apps/self-hosted/package.json", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(SERVER_VERSION, pkg.version);
  assert.match(SERVER_VERSION, /^\d+\.\d+\.\d+$/, "the server version is valid semver");
});

test("packaged release policy never expires and requires no key", () => {
  const pol = policyFor({ channel: "release", releasedOn: "2020-01-01", layout: "zip" });
  assert.equal(pol.kind, "open");
  const future = Date.parse("2050-01-01T00:00:00Z");
  const e = resolveBootLicense({ ...noKey, dev: false }, pol, future);
  assert.equal(e.exp, null);
  assert.equal(e.iss, "amalgative-apache-2.0");
  assert.equal(betaStatusLine(pol), null);
});
