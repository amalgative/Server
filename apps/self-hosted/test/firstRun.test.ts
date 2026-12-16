/**
 * The packaged launch step (`firstRun.ts`): create `server.env` once, pin the data
 * directory to the PACKAGE, and print the admin token only on the run that made it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBanner, prepareLaunch, SETTINGS_FILE, SETTINGS_TEMPLATE } from "../src/firstRun.ts";
import { loadConfig } from "../src/config.ts";

function pkgDir(template = true): string {
  const d = mkdtempSync(join(tmpdir(), "amed-firstrun-"));
  if (template) writeFileSync(join(d, SETTINGS_TEMPLATE), readFileSync(new URL("../package/server.env.example", import.meta.url)));
  return d;
}

const banner = (plan: ReturnType<typeof prepareLaunch>, hostCode: string) =>
  launchBanner({ plan, layout: "zip", version: "0.1.0", licence: null, port: 8788, tls: false, bindHost: "0.0.0.0", hostCode, adminEnabled: true, addresses: ["192.168.1.20"] });

test("first run creates server.env from the template with a token and host code; the second run creates nothing", () => {
  const d = pkgDir();
  try {
    const first = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    assert.equal(first.firstRun, true);
    assert.equal(first.settingsFile, join(d, SETTINGS_FILE));
    const text = readFileSync(first.settingsFile, "utf8");
    assert.match(text, /^# Amalgative Server settings\./, "the template's documentation must be carried into server.env");
    const token = /^AMED_ADMIN_TOKEN=(\S+)$/m.exec(text)?.[1];
    const code = /^AMED_HOST_CODE=(\S+)$/m.exec(text)?.[1];
    assert.equal(token, first.newAdminToken);
    assert.match(token!, /^[A-Za-z0-9_-]{43}$/);
    assert.match(code!, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    if (process.platform !== "win32") assert.equal(statSync(first.settingsFile).mode & 0o777, 0o600, "server.env holds the admin token");
    const cfg = loadConfig(first.env);
    assert.equal(cfg.adminToken, token);
    assert.equal(cfg.hostCode, code);

    const second = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    assert.equal(second.firstRun, false);
    assert.equal(second.newAdminToken, undefined, "⚠⚠ a later run must have no token to print");
    assert.equal(readFileSync(second.settingsFile, "utf8"), text, "the second run rewrote server.env");
    assert.equal(loadConfig(second.env).adminToken, token);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("⚠⚠ the banner prints the admin token on the first run ONLY", () => {
  const d = pkgDir();
  try {
    const first = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    const code = loadConfig(first.env).hostCode!;
    const b1 = banner(first, code);
    assert.ok(b1.includes(first.newAdminToken!));
    assert.ok(b1.includes("192.168.1.20:8788") && b1.includes("http://192.168.1.20:8788/admin") && b1.includes(code));
    const second = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    const b2 = banner(second, code);
    assert.ok(!b2.includes(first.newAdminToken!), "the admin token was printed on a later run");
    assert.ok(b2.includes(second.settingsFile), "a later run should say where the token is");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("the data directory is relative to the PACKAGE, never the working directory", () => {
  const d = pkgDir();
  try {
    const plan = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    assert.equal(plan.dataDir, join(d, "data"));
    assert.equal(loadConfig(plan.env).dataDir, join(d, "data"));
    const rel = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: { AMED_DATA_DIR: "elsewhere/rooms" } });
    assert.equal(rel.dataDir, join(d, "elsewhere/rooms"));
    const abs = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: { AMED_DATA_DIR: "/srv/amed" } });
    assert.equal(abs.dataDir, "/srv/amed");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a non-empty environment variable beats the file; an empty one does not blank it", () => {
  const d = pkgDir();
  try {
    const first = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: { AMED_ADMIN_TOKEN: "from-env" } });
    assert.equal(first.newAdminToken, undefined, "a token supplied by the environment must not be shadowed by a printed one");
    assert.match(readFileSync(first.settingsFile, "utf8"), /^AMED_ADMIN_TOKEN=$/m);
    assert.equal(loadConfig(first.env).adminToken, "from-env");
    const code = loadConfig(first.env).hostCode!;
    assert.ok(code.length > 0);
    assert.equal(loadConfig(prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: { AMED_HOST_CODE: "" } }).env).hostCode, code);
    assert.equal(loadConfig(prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: { AMED_HOST_CODE: "MINE" } }).env).hostCode, "MINE");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("Docker layout keeps server.env in the data volume, so it survives the container", () => {
  const d = pkgDir();
  const vol = mkdtempSync(join(tmpdir(), "amed-vol-"));
  try {
    const plan = prepareLaunch({ build: { layout: "docker" }, bundleDir: d, env: { AMED_DATA_DIR: vol } });
    assert.equal(plan.settingsFile, join(vol, SETTINGS_FILE));
    assert.equal(plan.dataDir, vol);
    assert.ok(plan.newAdminToken);
    const b = launchBanner({ plan, layout: "docker", version: "0.1.0", licence: null, port: 8788, tls: false, bindHost: "0.0.0.0", hostCode: "X", adminEnabled: true });
    assert.ok(b.includes("<this machine's address>:8788"), "a container's own interfaces are unreachable; the banner must not list them");
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(vol, { recursive: true, force: true });
  }
});

test("with no template beside the bundle it still writes a working server.env", () => {
  const d = pkgDir(false);
  try {
    const plan = prepareLaunch({ build: { layout: "zip" }, bundleDir: d, env: {} });
    assert.ok(loadConfig(plan.env).adminToken);
    assert.ok(loadConfig(plan.env).hostCode);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
