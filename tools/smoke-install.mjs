#!/usr/bin/env node
/**
 * End-to-end packaging, installer, bundled doctor, and upgrade smoke test:
 * 1. Packages the host platform ZIP via tools/package-server.mjs (--targets <host>).
 * 2. Runs infra/install/install.sh --from-dir into an isolated temporary HOME/install dir.
 * 3. Boots start.sh with AMED_ADMIN_TOKEN + AMED_JOIN_CODE, verifies /health, /info,
 *    /admin/state, and a WebSocket hello -> welcome handshake.
 * 4. Stops the server, runs doctor.sh check + doctor.sh backup.
 * 5. Re-runs install.sh --from-dir as an in-place upgrade and verifies server.env,
 *    data/rooms.db, and data/backups/pre-upgrade-*.sqlite preservation.
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostTarget = (() => {
  const p = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
  const a = process.arch === "arm64" ? "arm64" : "x64";
  return `${p}-${a}`;
})();

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function run(cmd, args, env = process.env) {
  const res = spawnSync(cmd, args, { cwd: ROOT, env, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return res;
}

if (process.platform === "win32") {
  console.log("smoke-install: Windows target packaging check not invoked via install.sh; skipping.");
  process.exit(0);
}

const work = mkdtempSync(join(tmpdir(), "amed-smoke-install-"));
const distDir = join(work, "dist");
const fakeHome = join(work, "home");
const installDir = join(work, "installed");
const adminToken = "smoke-admin-token-0123456789";

try {
  console.log(`smoke-install: packaging ${hostTarget} into ${distDir}...`);
  run(process.execPath, [join(ROOT, "tools/package-server.mjs"), "--targets", hostTarget, "--out", distDir]);
  assert.ok(existsSync(join(distDir, "SHA256SUMS.txt")));
  assert.ok(existsSync(join(distDir, "latest.json")));

  const isoEnv = { ...process.env, HOME: fakeHome };
  console.log(`smoke-install: running install.sh --from-dir into ${installDir}...`);
  run("sh", [join(ROOT, "infra/install/install.sh"), "--from-dir", distDir, "--dir", installDir], isoEnv);

  assert.ok(existsSync(join(installDir, "server.mjs")));
  assert.ok(existsSync(join(installDir, "doctor.mjs")));
  assert.ok(existsSync(join(installDir, "doctor.sh")));
  assert.ok(existsSync(join(installDir, "start.sh")));
  assert.ok(existsSync(join(fakeHome, ".local/bin/amalgative-server")));
  assert.ok(existsSync(join(installDir, "VERSION")));
  const svcRes = spawnSync(join(fakeHome, ".local/bin/amalgative-server"), ["service", "status"], {
    env: { ...process.env, HOME: fakeHome },
    encoding: "utf8",
  });
  assert.equal(svcRes.status, 0, `service status failed: ${svcRes.stderr}`);

  const port = await freePort();
  const dataDir = join(installDir, "data");
  const envFile = join(installDir, "server.env");
  writeFileSync(
    envFile,
    `AMED_SERVER_HOST=127.0.0.1\nAMED_SERVER_PORT=${port}\nAMED_ADMIN_TOKEN=${adminToken}\nAMED_JOIN_CODE=smoke-join\n`,
    { mode: 0o600 },
  );

  const child = spawn(join(installDir, "start.sh"), [], {
    cwd: installDir,
    env: {
      ...isoEnv,
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: String(port),
      AMED_DATA_DIR: dataDir,
      AMED_ENV_FILE: envFile,
      AMED_ADMIN_TOKEN: adminToken,
      AMED_JOIN_CODE: "smoke-join",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let logs = "";
  child.stdout.on("data", (d) => { logs += d; });
  child.stderr.on("data", (d) => { logs += d; });

  try {
    const base = `http://127.0.0.1:${port}`;
    let healthy = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) {
          healthy = true;
          break;
        }
      } catch {
        /* waiting */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(healthy, `installed server never became healthy:\n${logs}`);

    const info = await (await fetch(`${base}/info`)).json();
    assert.equal(info.license, "Apache-2.0");
    assert.equal(info.adminConfigured, true);

    const state = await fetch(`${base}/admin/state`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(state.status, 200);

    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      const timer = setTimeout(() => reject(new Error("WS welcome timeout")), 5000);
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            protocol: 1,
            schemaVersion: "1.0.0",
            room: "doc:smoke/s1",
            clientId: "smoke-ws",
            token: "smoke-join",
            presence: { name: "Smoke", color: "#38bdf8" },
          }),
        );
      };
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.t === "welcome") {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      };
      ws.onerror = (e) => {
        clearTimeout(timer);
        reject(e);
      };
    });
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }

  console.log("smoke-install: running bundled doctor.sh check & backup...");
  run(join(installDir, "doctor.sh"), ["check"], { ...isoEnv, AMED_DATA_DIR: dataDir });
  const manualBkp = join(work, "manual-backup.sqlite");
  run(join(installDir, "doctor.sh"), ["backup", manualBkp], { ...isoEnv, AMED_DATA_DIR: dataDir });
  assert.ok(existsSync(manualBkp));

  console.log("smoke-install: testing in-place upgrade preservation...");
  run("sh", [join(ROOT, "infra/install/install.sh"), "--from-dir", distDir, "--dir", installDir], isoEnv);
  assert.match(readFileSync(envFile, "utf8"), /AMED_JOIN_CODE=smoke-join/);
  assert.ok(existsSync(join(dataDir, "rooms.db")));
  const bkpFiles = readdirSync(join(dataDir, "backups"));
  assert.ok(bkpFiles.some((f) => f.startsWith("pre-upgrade-") && f.endsWith(".sqlite")), `expected pre-upgrade-*.sqlite in ${bkpFiles.join(", ")}`);

  console.log("smoke-install: ALL CHECKS PASSED.");
} finally {
  rmSync(work, { recursive: true, force: true });
}
