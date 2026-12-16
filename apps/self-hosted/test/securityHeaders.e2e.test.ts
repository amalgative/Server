/**
 * Security hardening tests:
 * - Defensive security headers (CSP, X-Frame-Options, nosniff, Referrer-Policy, no-store) on /admin & /login
 * - Built-in GET /login page renders cleanly for off/email/oidc configs
 * - Per-IP rate limiting on repeated failed /admin/* bearer attempts without locking out valid admin callers
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "sec-admin-token";

function cfg(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: ADMIN,
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_sec",
    hostCode: "",
    ...over,
  };
}

test("GET /admin and GET /login emit strict security headers and GET /login renders sign-in UI", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-sec-headers-"));
  const server = await startSelfHostedServer(
    cfg(dataDir, {
      oidcIssuer: "https://accounts.google.com",
      oidcClientId: "sec-client",
    }),
  );
  try {
    const http = server.url.replace(/^ws/, "http");
    for (const route of ["/admin", "/login"]) {
      const res = await fetch(`${http}${route}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("cache-control"), "no-store");
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      const html = await res.text();
      if (route === "/login") {
        assert.match(html, /Amalgative Server Sign In/);
        assert.match(html, /\/auth\/config/);
      }
    }

    const info = await fetch(`${http}/info`);
    assert.equal(info.status, 200);
    assert.equal(info.headers.get("x-content-type-options"), "nosniff");
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Failed /admin/* bearer attempts are rate-limited (429 after 15 misses) while valid tokens still succeed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-sec-ratelimit-"));
  const server = await startSelfHostedServer(cfg(dataDir));
  try {
    const http = server.url.replace(/^ws/, "http");
    for (let i = 0; i < 15; i++) {
      const bad = await fetch(`${http}/admin/state`, { headers: { authorization: "Bearer wrong" } });
      assert.equal(bad.status, 401, `attempt ${i + 1} should return 401`);
    }
    const throttled = await fetch(`${http}/admin/state`, { headers: { authorization: "Bearer wrong" } });
    assert.equal(throttled.status, 429);

    const valid = await fetch(`${http}/admin/state`, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(valid.status, 200);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
