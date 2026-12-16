import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("docs/openapi.yaml matches package version and documents core API endpoints", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  const yaml = readFileSync(new URL("../../../docs/openapi.yaml", import.meta.url), "utf8");

  assert.match(yaml, /^openapi:\s*3\.1\.0/m);
  assert.ok(yaml.includes(`version: "${pkg.version}"`), `openapi.yaml must declare version "${pkg.version}"`);

  for (const route of [
    "/health:",
    "/info:",
    "/metrics:",
    "/login:",
    "/auth/sessions:",
    "/auth/logout-others:",
    "/mcp:",
    "/pki/{kind}:",
    "/admin/state:",
    "/admin/diagnostics:",
    "/admin/owner-tokens:",
    "/admin/permissions:",
    "/admin/webhooks:",
    "/admin/audit:",
  ]) {
    assert.ok(yaml.includes(route), `openapi.yaml missing path ${route}`);
  }
});
