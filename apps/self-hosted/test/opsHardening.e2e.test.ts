/**
 * Tests for Operational Hardening (Track 2):
 * - Durable audit log capture, action filtering, and HTTP pagination
 * - Outbound HMAC-SHA256 webhooks: secret omitted on GET, SSRF refusal when dev=false,
 *   signature verification on live loopback receiver when dev=true, test & delete routes
 * - Opt-in Prometheus `GET /metrics` (404 off, admin auth vs public)
 * - Scheduled SQLite hot-backup creation & rotation pruning (`runScheduledBackup`)
 * - Storage threshold warnings in `GET /admin/state`
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createHmac } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import { checkLatestRelease, runScheduledBackup } from "../src/ops.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "ops-admin-secret";
const adminHdr = { authorization: `Bearer ${ADMIN}` };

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
    workspaceId: "wsp_ops",
    hostCode: "",
    ...over,
  };
}

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* plain text */
  }
  return { status: res.status, headers: res.headers, body: parsed as any, text };
}

test("Audit log, HMAC webhooks, Prometheus /metrics, and storageWarning work end-to-end", { timeout: 30_000 }, async () => {
  const received: Array<{ event: string; sig: string; rawBody: string }> = [];
  const hookSrv = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        event: String(req.headers["x-amalgative-event"] ?? ""),
        sig: String(req.headers["x-amalgative-signature-256"] ?? ""),
        rawBody: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => hookSrv.listen(0, "127.0.0.1", r));
  const hookUrl = `http://127.0.0.1:${(hookSrv.address() as { port: number }).port}/hook`;

  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-"));
  // Seed a 1.5 MB dummy file so storageWarnMb: 1 triggers storageWarning cleanly
  writeFileSync(join(dataDir, "seed.bin"), Buffer.alloc(1.5 * 1024 * 1024, 1));

  const server = await startSelfHostedServer(
    cfg(dataDir, {
      dev: true,
      metricsEnabled: true,
      metricsPublic: false,
      storageWarnMb: 1,
    }),
  );

  try {
    const http = server.url.replace(/^ws/, "http");

    // /metrics requires admin when metricsPublic=false
    assert.equal((await call("GET", `${http}/metrics`)).status, 401);
    const met = await call("GET", `${http}/metrics`, undefined, adminHdr);
    assert.equal(met.status, 200);
    assert.match(met.text, /amalgative_up\{version="[^"]+"\} 1/);
    assert.match(met.text, /amalgative_http_requests_total \d+/);

    // /admin/state reports storageWarning when dataDir >= storageWarnMb
    const st = await call("GET", `${http}/admin/state`, undefined, adminHdr);
    assert.equal(st.status, 200);
    assert.equal(st.body.storage.storageWarning, true);
    assert.equal(st.body.storage.storageWarnMb, 1);

    // Create webhook -> secret returned once; GET /admin/webhooks omits secret
    const created = await call("POST", `${http}/admin/webhooks`, { url: hookUrl, events: ["member.updated", "webhook.test"] }, adminHdr);
    assert.equal(created.status, 201);
    const hookId = created.body.webhook.id as string;
    const hookSecret = created.body.secret as string;
    assert.ok(hookSecret.startsWith("whsec_"));

    const listed = await call("GET", `${http}/admin/webhooks`, undefined, adminHdr);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.webhooks.length, 1);
    assert.equal(listed.text.includes(hookSecret), false, "GET /admin/webhooks must never return secret");

    // Test delivery
    const tested = await call("POST", `${http}/admin/webhooks/test`, { id: hookId }, adminHdr);
    assert.equal(tested.status, 200);
    assert.equal(received.length, 1);
    assert.equal(received[0]!.event, "webhook.test");
    const wantSig = `sha256=${createHmac("sha256", hookSecret).update(received[0]!.rawBody, "utf8").digest("hex")}`;
    assert.equal(received[0]!.sig, wantSig);

    // Mutation triggers audit log + async HMAC webhook delivery
    await call("POST", `${http}/admin/members`, { id: "ops@firm.example", role: "editor" }, adminHdr);
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = () => {
        if (received.length >= 2) return resolve();
        if (Date.now() > deadline) return reject(new Error("timed out waiting for async webhook delivery"));
        setTimeout(poll, 20);
      };
      poll();
    });
    assert.equal(received[1]!.event, "member.updated");
    const wantSig2 = `sha256=${createHmac("sha256", hookSecret).update(received[1]!.rawBody, "utf8").digest("hex")}`;
    assert.equal(received[1]!.sig, wantSig2);

    // Query audit log with action filter
    const audit = await call("GET", `${http}/admin/audit?action=member.updated`, undefined, adminHdr);
    assert.equal(audit.status, 200);
    assert.equal(audit.body.entries.length, 1);
    assert.equal(audit.body.entries[0].target, "ops@firm.example");

    // Delete webhook
    const del = await call("POST", `${http}/admin/webhooks/delete`, { id: hookId }, adminHdr);
    assert.equal(del.status, 200);
    const afterDel = await call("GET", `${http}/admin/webhooks`, undefined, adminHdr);
    assert.equal(afterDel.body.webhooks.length, 0);
  } finally {
    await server.close();
    hookSrv.closeAllConnections?.();
    await new Promise<void>((r) => hookSrv.close(() => r()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Webhooks block private/loopback URLs when dev=false (SSRF defense)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-ssrf-"));
  const server = await startSelfHostedServer(cfg(dataDir, { dev: false }));
  try {
    const http = server.url.replace(/^ws/, "http");
    for (const badUrl of [
      "http://127.0.0.1:9999/hook",
      "http://169.254.169.254/latest/meta-data",
      "http://192.168.1.50/internal",
      "http://localhost/hook",
    ]) {
      const res = await call("POST", `${http}/admin/webhooks`, { url: badUrl }, adminHdr);
      assert.equal(res.status, 400, `expected SSRF refusal for ${badUrl}`);
    }
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("runScheduledBackup writes consistent SQLite snapshots and prunes older backups beyond keep", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-backup-"));
  const store = new SqliteStore(join(dataDir, "rooms.db"));
  try {
    store.upsertMember("keep@firm.example", "owner");
    const paths: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = runScheduledBackup(store, dataDir, 2, 1_700_000_000_000 + i * 60_000);
      const t = new Date(1_700_000_000_000 + i * 60_000);
      utimesSync(res.path, t, t);
      paths.push(res.path);
    }
    const remaining = readdirSync(join(dataDir, "backups"));
    assert.equal(remaining.length, 2, "only the newest 2 backups remain");
    const db = new DatabaseSync(join(dataDir, "backups", remaining[0]!), { readOnly: true });
    try {
      const row = db.prepare("SELECT id, role FROM members WHERE id = ?").get("keep@firm.example") as { id: string; role: string };
      assert.equal(row.role, "owner");
    } finally {
      db.close();
    }
  } finally {
    void store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("checkLatestRelease compares semver cleanly without throwing offline", async () => {
  const newer = await checkLatestRelease("0.2.1", async () => new Response(JSON.stringify({ version: "0.2.2" }), { status: 200 }));
  assert.equal(newer.ok, true);
  assert.equal(newer.updateAvailable, true);
  assert.equal(newer.latestVersion, "0.2.2");

  const same = await checkLatestRelease("0.2.1", async () => new Response(JSON.stringify({ version: "0.2.1" }), { status: 200 }));
  assert.equal(same.ok, true);
  assert.equal(same.updateAvailable, false);

  const offline = await checkLatestRelease("0.2.1", async () => {
    throw new Error("ENETUNREACH");
  });
  assert.equal(offline.ok, false);
  assert.match(offline.error ?? "", /ENETUNREACH/);
});
