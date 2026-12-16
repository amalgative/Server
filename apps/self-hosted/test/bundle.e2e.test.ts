/**
 * Boots the BUNDLE, not the source — the `server.mjs` that ships in the beta zips and
 * the Docker image, built by `tools/package-server.mjs --bundle-only`.
 *
 * ⚠⚠ Why this exists as well as every source e2e test: the bundle is a different
 * program. esbuild must have inlined the build constant, `admin.html` must be found
 * beside the bundle, CommonJS dependencies must `require` Node built-ins inside an ESM
 * file, the entrypoint guard must fire for a bundle, and the data directory must follow
 * the PACKAGE rather than the working directory. None of that is exercised by
 * importing `src/server.ts`.
 *
 * It uses whatever `node` runs the tests; the Node 24 runtime inside the zips is
 * checked by hand (see the commit that added this).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PACKAGER = join(ROOT, "tools/package-server.mjs");
const VERSION = (JSON.parse(readFileSync(join(ROOT, "apps/self-hosted/package.json"), "utf8")) as { version: string }).version;

function bundle(released: string): string {
  const dir = mkdtempSync(join(tmpdir(), "amed-bundle-"));
  const r = spawnSync(process.execPath, [PACKAGER, "--bundle-only", "--out", dir, "--released", released], { encoding: "utf8" });
  assert.equal(r.status, 0, `the packager failed:\n${r.stdout}\n${r.stderr}`);
  return dir;
}

interface Running {
  child: ChildProcess;
  out: () => string;
  port: number;
}

/** Start the bundle from an UNRELATED working directory, on a free port, loopback only. */
async function boot(dir: string, cwd: string): Promise<Running> {
  const child = spawn(process.execPath, [join(dir, "server.mjs")], {
    cwd,
    /* ⚠ A clean env: nothing from the test runner's own AMED_* may leak in. */
    env: { PATH: process.env.PATH ?? "", AMED_SERVER_PORT: "0", AMED_SERVER_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (d) => (out += String(d)));
  child.stderr!.on("data", (d) => (out += String(d)));
  const port = await new Promise<number>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the bundle did not start in 20 s:\n${out}`)), 20_000);
    const poll = setInterval(() => {
      const m = /Press Ctrl\+C to stop/.test(out) && /127\.0\.0\.1:(\d+)/.exec(out);
      if (m) { clearInterval(poll); clearTimeout(t); resolve(Number(m[1])); }
    }, 50);
    child.on("exit", (c) => { clearInterval(poll); clearTimeout(t); reject(new Error(`the bundle exited (${c}):\n${out}`)); });
  });
  return { child, out: () => out, port };
}

async function stop(r: Running): Promise<number | null> {
  if (r.child.exitCode !== null) return r.child.exitCode;
  const done = new Promise<number | null>((res) => r.child.once("exit", (c) => res(c)));
  r.child.kill("SIGTERM");
  return done;
}

const post = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};

test("the BUNDLE boots keyless, answers /health, and survives a restart with its data", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const dir = bundle(today);
  const cwd = mkdtempSync(join(tmpdir(), "amed-cwd-"));
  let run: Running | null = null;
  try {
    run = await boot(dir, cwd);
    const http = `http://127.0.0.1:${run.port}`;
    assert.deepEqual(await (await fetch(`${http}/health`)).json(), { ok: true });
    const info = (await (await fetch(`${http}/info`)).json()) as { version: string; build: { channel: string; releasedOn: string } | null };
    assert.equal(info.version, VERSION);
    assert.deepEqual({ channel: info.build?.channel, releasedOn: info.build?.releasedOn }, { channel: "release", releasedOn: today }, "the build constant did not reach the bundle");
    assert.equal((await fetch(`${http}/admin`)).status, 200, "admin.html was not found beside the bundle");
    assert.equal((await fetch(`${http}/login`)).status, 200, "login page did not serve from the bundle");

    const first = run.out();
    assert.match(first, /Apache-2\.0 open source/);
    const env = readFileSync(join(dir, "server.env"), "utf8");
    const token = /^AMED_ADMIN_TOKEN=(\S+)$/m.exec(env)![1]!;
    const hostCode = /^AMED_HOST_CODE=(\S+)$/m.exec(env)![1]!;
    assert.ok(first.includes(token), "the first run must show the admin token");
    assert.ok(first.includes(hostCode), "the first run must show the host code");
    assert.ok(existsSync(join(dir, "data", "rooms.db")), "⚠⚠ the data directory must be beside the bundle");
    assert.ok(!existsSync(join(cwd, "data")), "⚠⚠ the data directory followed the working directory");

    // The admin token works, and a Huddle can be created with the host code.
    assert.equal((await fetch(`${http}/admin/state`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    const made = await post(`${http}/huddles`, { title: "Bundle probe", identity: "ann@firm.example", hostCode });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    assert.equal(await stop(run), 0, "SIGTERM should close cleanly");
    run = await boot(dir, cwd);
    const second = run.out();
    assert.ok(!second.includes(token), "⚠⚠ the admin token was printed after the first run");
    assert.ok(second.includes(hostCode));
    const again = `http://127.0.0.1:${run.port}`;
    const joined = await post(`${again}/huddles/join`, { code: made.body.code, identity: "ann@firm.example", hostKey: made.body.hostKey });
    assert.equal(joined.status, 200, `the Huddle did not survive the restart: ${JSON.stringify(joined.body)}`);
  } finally {
    if (run) await stop(run);
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("old packaged bundles never expire under Apache-2.0", async () => {
  const dir = bundle("2020-01-01");
  const cwd = mkdtempSync(join(tmpdir(), "amed-cwd-old-"));
  let run: Running | null = null;
  try {
    run = await boot(dir, cwd);
    const http = `http://127.0.0.1:${run.port}`;
    assert.deepEqual(await (await fetch(`${http}/health`)).json(), { ok: true });
  } finally {
    if (run) await stop(run);
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
