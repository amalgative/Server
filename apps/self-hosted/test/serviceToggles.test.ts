import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, SHEET_SCHEMA_VERSION } from "@amalgative/protocol";
import { loadConfig, type SelfHostedConfig } from "../src/config.ts";
import { startSelfHostedServer, type SelfHostedExtensions } from "../src/server.ts";

const ADMIN = "svc-toggles-admin-token";

function makeConfig(dataDir: string, overrides: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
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
    workspaceId: "default",
    autoReplyPollSeconds: 0,
    ...overrides,
  };
}

async function reqJson(
  url: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  let body: Record<string, any> = {};
  try {
    body = (await res.json()) as Record<string, any>;
  } catch {
    body = {};
  }
  return { status: res.status, body };
}

test("default service toggle states are advertised in /info and /admin/services", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-svc-defaults-"));
  const srv = await startSelfHostedServer(makeConfig(dir));
  const http = `http://127.0.0.1:${srv.port}`;
  try {
    const info = await reqJson(`${http}/info`);
    assert.equal(info.status, 200);
    assert.deepEqual(info.body.services, {
      redline: true,
      draft: true,
      sequence: true,
      record: true,
      mailDav: true,
      mailShares: true,
      mailAutoReply: true,
      mcp: true,
      pkiRelay: false,
    });
    assert.equal(info.body.pkiRelay.enabled, false);
    assert.equal(info.body.signRequests.enabled, true);
    assert.equal(info.body.mailIntegration.enabled, true);
    assert.equal(info.body.mailIntegration.mailShares, true);
    assert.equal(info.body.mailIntegration.autoReply, true);

    assert.equal((await reqJson(`${http}/admin/services`)).status, 401);

    const list = await reqJson(`${http}/admin/services`, { token: ADMIN });
    assert.equal(list.status, 200);
    assert.equal(list.body.enabledCount, 8);
    assert.equal(list.body.totalCount, 9);
    assert.equal(list.body.services.length, 9);
    const pki = list.body.services.find((s: { key: string }) => s.key === "pkiRelay");
    assert.equal(pki.enabled, false);
    assert.equal(pki.source, "default");

    const state = await reqJson(`${http}/admin/state`, { token: ADMIN });
    assert.equal(state.status, 200);
    assert.equal(state.body.services.pkiRelay, false);
    assert.equal(state.body.services.redline, true);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AMED_ENABLE_* env vars set boot defaults and admin reset falls back to env", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-svc-env-"));
  const cfg = loadConfig({
    AMED_SERVER_HOST: "127.0.0.1",
    AMED_SERVER_PORT: "0",
    AMED_DATA_DIR: dir,
    AMED_DEV: "1",
    AMED_ADMIN_TOKEN: ADMIN,
    AMED_AUTO_REPLY_POLL_SECONDS: "0",
    AMED_ENABLE_DRAFT: "0",
    AMED_ENABLE_MCP: "false",
    AMED_ENABLE_MAIL_AUTO_REPLY: "off",
    AMED_PKI_RELAY: "1",
  });
  const srv = await startSelfHostedServer(cfg);
  const http = `http://127.0.0.1:${srv.port}`;
  try {
    const info = await reqJson(`${http}/info`);
    assert.equal(info.body.services.draft, false);
    assert.equal(info.body.services.mcp, false);
    assert.equal(info.body.services.mailAutoReply, false);
    assert.equal(info.body.services.pkiRelay, true);
    assert.equal(info.body.pkiRelay.enabled, true);

    assert.equal((await reqJson(`${http}/draft-spaces`, { method: "POST", body: {} })).status, 503);
    assert.equal((await reqJson(`${http}/mcp`, { method: "POST", body: {} })).status, 503);
    assert.equal((await reqJson(`${http}/mail/auto-reply?email=a@example.com`, { token: ADMIN })).status, 503);

    // Override draft ON from /admin/services, then reset back to env (OFF)
    const on = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { service: "draft", enabled: true },
    });
    assert.equal(on.status, 200);
    const draftAfterOn = on.body.services.find((s: { key: string }) => s.key === "draft");
    assert.equal(draftAfterOn.enabled, true);
    assert.equal(draftAfterOn.source, "admin");

    const reset = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { service: "draft", enabled: null },
    });
    assert.equal(reset.status, 200);
    const draftAfterReset = reset.body.services.find((s: { key: string }) => s.key === "draft");
    assert.equal(draftAfterReset.enabled, false);
    assert.equal(draftAfterReset.source, "env");
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live toggling gates HTTP routes, uploads, pkiRelay, and persists across restart", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-svc-live-"));
  let srv = await startSelfHostedServer(makeConfig(dir));
  let http = `http://127.0.0.1:${srv.port}`;
  try {
    // Toggle Redline, Draft, Sequence, Mail DAV, Mail Shares, Mail Auto-Reply, MCP off; PKI on
    const put = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: {
        services: {
          redline: false,
          draft: false,
          sequence: false,
          record: false,
          mailDav: false,
          mailShares: false,
          mailAutoReply: false,
          mcp: false,
          pkiRelay: true,
        },
      },
    });
    assert.equal(put.status, 200);
    assert.equal(put.body.enabledCount, 1);

    // Every disabled HTTP service returns 503 { error: "service disabled", service }
    for (const [url, expectedSvc, method, body] of [
      [`${http}/huddles`, "redline", "POST", {}],
      [`${http}/d/tok`, "redline", "GET", undefined],
      [`${http}/planrooms`, "redline", "POST", {}],
      [`${http}/s/tok`, "redline", "GET", undefined],
      [`${http}/sign-requests`, "redline", "GET", undefined],
      [`${http}/open/sign`, "redline", "GET", undefined],
      [`${http}/draft-spaces`, "draft", "POST", {}],
      [`${http}/workspace/sheets`, "sequence", "GET", undefined],
      [`${http}/p/tok`, "sequence", "GET", undefined],
      [`${http}/record/workspaces/ws-main/events/sync`, "record", "POST", { workspace: "ws-main", events: [] }],
      [`${http}/record/workspaces/ws-main/blobs/0123456789abcdef`, "record", "GET", undefined],
      [`${http}/me/spaces`, "mailDav", "GET", undefined],
      [`${http}/.well-known/caldav`, "mailDav", "PROPFIND", undefined],
      [`${http}/carddav/directory/`, "mailDav", "GET", undefined],
      [`${http}/mail-shares/ms_00000000000000000000`, "mailShares", "GET", undefined],
      [`${http}/mail/auto-reply?email=a@example.com`, "mailAutoReply", "GET", undefined],
      [`${http}/mcp`, "mcp", "POST", {}],
    ] as const) {
      const r = await reqJson(url, { method, token: ADMIN, body });
      assert.equal(r.status, 503, `${method} ${url} expected 503, got ${r.status}`);
      assert.equal(r.body.error, "service disabled");
      assert.equal(r.body.service, expectedSvc);
    }

    // Upload target gating
    const upl = await reqJson(`${http}/uploads`, {
      method: "POST",
      token: ADMIN,
      body: { target: "mail-share", sha256: "a".repeat(64), totalBytes: 12 },
    });
    assert.equal(upl.status, 503);
    assert.equal(upl.body.service, "mailShares");

    // CORS preflight still responds 204 even when disabled
    const opt = await fetch(`${http}/huddles`, { method: "OPTIONS" });
    assert.equal(opt.status, 204);

    // PKI relay is live immediately without restart (missing/invalid upstream target returns 400, not 404)
    const pkiOn = await fetch(`${http}/pki/tsa`);
    assert.notEqual(pkiOn.status, 404);

    // /info reflects live flags
    const info = await reqJson(`${http}/info`);
    assert.equal(info.body.pkiRelay.enabled, true);
    assert.equal(info.body.signRequests.enabled, false);
    assert.equal(info.body.mailIntegration.enabled, false);
    assert.equal(info.body.mailIntegration.mailShares, false);
    assert.equal(info.body.mailIntegration.autoReply, false);
    assert.match(info.body.connectUri, /pki=%2Fpki/);

    // Restart and confirm SQLite persistence
    await srv.close();
    srv = await startSelfHostedServer(makeConfig(dir));
    http = `http://127.0.0.1:${srv.port}`;

    const infoAfter = await reqJson(`${http}/info`);
    assert.equal(infoAfter.body.services.redline, false);
    assert.equal(infoAfter.body.services.pkiRelay, true);
    assert.equal((await reqJson(`${http}/workspace/sheets`, { token: ADMIN })).status, 503);

    // Re-enable sequence & disable pkiRelay live
    await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { services: { sequence: true, pkiRelay: false } },
    });
    const sheets = await reqJson(`${http}/workspace/sheets`, { token: ADMIN });
    assert.equal(sheets.status, 200);
    const pkiOff = await fetch(`${http}/pki/tsa`);
    assert.equal(pkiOff.status, 404);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only admin token can read but not toggle services; disableMailAutoReply stays locked", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-svc-lock-"));
  const ext: SelfHostedExtensions = { disableMailAutoReply: true };
  const srv = await startSelfHostedServer(makeConfig(dir), ext);
  const http = `http://127.0.0.1:${srv.port}`;
  try {
    // Issue read-only scoped admin token
    const minted = await reqJson(`${http}/admin/admin-tokens`, {
      method: "POST",
      token: ADMIN,
      body: { label: "ro-check", scope: "admin-readonly" },
    });
    assert.equal(minted.status, 201);
    const roToken = minted.body.token as string;

    const roGet = await reqJson(`${http}/admin/services`, { token: roToken });
    assert.equal(roGet.status, 200);
    const ar = roGet.body.services.find((s: { key: string }) => s.key === "mailAutoReply");
    assert.equal(ar.enabled, false);
    assert.equal(ar.locked, true);
    assert.equal(ar.source, "locked");

    const roPut = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: roToken,
      body: { service: "mcp", enabled: false },
    });
    assert.equal(roPut.status, 403);

    // Root admin cannot unlock mailAutoReply when host locked it off
    const unlock = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { service: "mailAutoReply", enabled: true },
    });
    assert.equal(unlock.status, 403);
    assert.equal((await reqJson(`${http}/mail/auto-reply?email=a@example.com`, { token: ADMIN })).status, 403);

    // Invalid probe payload returns 400
    const bad = await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { identity: "probe@x" },
    });
    assert.equal(bad.status, 400);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WebSocket joins are rejected when the corresponding service is disabled", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-svc-ws-"));
  const srv = await startSelfHostedServer(makeConfig(dir));
  const http = `http://127.0.0.1:${srv.port}`;
  try {
    await reqJson(`${http}/admin/services`, {
      method: "PUT",
      token: ADMIN,
      body: { service: "sequence", enabled: false },
    });

    const msg = await new Promise<Record<string, any>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}`);
      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            protocol: PROTOCOL_VERSION,
            schemaVersion: SCHEMA_VERSION,
            product: "sequence",
            productSchemaVersion: SHEET_SCHEMA_VERSION,
            room: "project:demo",
            clientId: "seq-client",
            token: "",
            identity: "a@example.com",
            presence: { name: "A", color: "#08f" },
          }),
        );
      });
      ws.on("message", (data) => {
        const parsed = JSON.parse(data.toString("utf8")) as Record<string, any>;
        ws.close();
        resolve(parsed);
      });
      ws.on("error", reject);
      setTimeout(() => {
        ws.close();
        reject(new Error("ws timeout"));
      }, 5000).unref();
    });

    assert.equal(msg.t, "error");
    assert.equal(msg.code, "unauthorized");
    assert.match(String(msg.message), /Sequence service is disabled/i);
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
