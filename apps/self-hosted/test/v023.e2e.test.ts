import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION } from "@amalgative/protocol";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";

test("graceful shutdown closes live WS clients with 1001 server_shutdown", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-shutdown-drain-"));
  try {
    const server = await startSelfHostedServer({
      ...loadConfig({}),
      host: "127.0.0.1",
      port: 0,
      dataDir,
      joinCode: "drain-code",
      adminToken: "drain-admin-token-0123456789",
      dev: true,
    });

    const ws = new WebSocket(server.url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            protocol: PROTOCOL_VERSION,
            schemaVersion: SCHEMA_VERSION,
            room: "doc:drain/d1",
            clientId: "c1",
            token: "drain-code",
            presence: { name: "Drain Tester", color: "#4c9aff" },
          }),
        );
      });
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { t: string };
        if (msg.t === "welcome") resolve();
      });
      ws.once("error", reject);
    });

    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });

    await server.close();
    const closed = await closePromise;
    assert.equal(closed.code, 1001);
    assert.equal(closed.reason, "server_shutdown");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("SqliteStore maintenance prunes expired challenges, old sessions, and aged audit rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-maint-test-"));
  const store = new SqliteStore(join(dir, "rooms.db"));
  try {
    const now = 1_800_000_000_000;
    const oldTime = now - 100 * 86_400_000;
    const recentTime = now - 2 * 86_400_000;

    store.createAuthChallenge({
      id: "ch-old",
      email: "a@firm.example",
      codeHash: "h1",
      magicHash: "m1",
      createdAt: oldTime,
      expiresAt: oldTime + 60_000,
      attemptsLeft: 5,
      consumedAt: null,
    });

    store.createAuthSession({
      id: "s-expired-old",
      identity: "a@firm.example",
      name: "A",
      provider: "email",
      tokenHash: "th-old",
      createdAt: oldTime,
      expiresAt: oldTime + 1000,
      lastSeen: oldTime,
      revokedAt: null,
    });
    store.createAuthSession({
      id: "s-live",
      identity: "a@firm.example",
      name: "A",
      provider: "email",
      tokenHash: "th-live",
      createdAt: recentTime,
      expiresAt: now + 86_400_000,
      lastSeen: recentTime,
      revokedAt: null,
    });

    store.appendAudit({ at: oldTime, actor: "admin", action: "old.event", target: "t1", detail: "" });
    store.appendAudit({ at: recentTime, actor: "admin", action: "recent.event", target: "t2", detail: "" });

    const stats = store.runMaintenance({ now, auditRetentionDays: 90, sessionGraceMs: 30 * 86_400_000 });
    assert.equal(stats.challenges, 1);
    assert.equal(stats.sessions, 1);
    assert.equal(stats.audit, 1);

    assert.equal(store.listAuthSessionsForIdentity("a@firm.example", now).map((s) => s.id).join(","), "s-live");
    assert.equal(store.listAudit({ limit: 10 }).map((e) => e.action).join(","), "recent.event");
    assert.equal(store.quickIntegrityCheck().ok, true);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/admin/diagnostics redacts secrets and /auth/sessions + /auth/logout-others work per identity", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-v023-api-"));
  const adminToken = "super-secret-admin-token-0123456789";
  const server = await startSelfHostedServer({
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir,
    adminToken,
    hostCode: "secret-host-code",
    joinCode: "secret-join-code",
    authMode: "optional",
    dev: true,
  });
  try {
    const httpBase = server.url.replace(/^ws/, "http");

    // 1. Verify /admin/diagnostics redaction + integrity + readiness
    const diagRes = await fetch(`${httpBase}/admin/diagnostics`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(diagRes.status, 200);
    assert.match(diagRes.headers.get("content-disposition") ?? "", /attachment; filename="amalgative-diagnostics-/);
    const diagText = await diagRes.text();
    assert.ok(!diagText.includes(adminToken));
    assert.ok(!diagText.includes("secret-host-code"));
    assert.ok(!diagText.includes("secret-join-code"));
    const diag = JSON.parse(diagText) as { integrity: { ok: boolean }; readiness: Array<{ id: string }>; config: { joinCodeSet: boolean } };
    assert.equal(diag.integrity.ok, true);
    assert.ok(diag.readiness.length >= 5);
    assert.equal(diag.config.joinCodeSet, true);

    // 2. Verify GET /login includes desktop handoff + logout-others controls
    const loginHtml = await (await fetch(`${httpBase}/login`)).text();
    assert.ok(loginHtml.includes("/auth/logout-others"));
    assert.ok(loginHtml.includes("app_redirect"));

    // 3. Verify GET /auth/sessions & POST /auth/logout-others via SQLite sessions
    const store = new SqliteStore(join(dataDir, "rooms.db"));
    const now = Date.now();
    const tok1 = "ams_test_session_one";
    const tok2 = "ams_test_session_two";
    store.createAuthSession({
      id: "sess-1",
      identity: "maya@firm.example",
      name: "Maya",
      provider: "email",
      tokenHash: createHash("sha256").update(tok1).digest("base64url"),
      createdAt: now - 5000,
      expiresAt: now + 3_600_000,
      lastSeen: now - 1000,
      revokedAt: null,
    });
    store.createAuthSession({
      id: "sess-2",
      identity: "maya@firm.example",
      name: "Maya",
      provider: "email",
      tokenHash: createHash("sha256").update(tok2).digest("base64url"),
      createdAt: now - 2000,
      expiresAt: now + 3_600_000,
      lastSeen: now - 500,
      revokedAt: null,
    });
    await store.close();

    const listRes = await fetch(`${httpBase}/auth/sessions`, { headers: { authorization: `Bearer ${tok1}` } });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { sessions: Array<{ id: string; current: boolean }> };
    assert.equal(listed.sessions.length, 2);
    assert.equal(listed.sessions.find((s) => s.id === "sess-1")?.current, true);

    const outRes = await fetch(`${httpBase}/auth/logout-others`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok1}` },
    });
    assert.equal(outRes.status, 200);
    assert.equal(((await outRes.json()) as { revoked: number }).revoked, 1);

    // tok1 remains active; tok2 is now revoked
    assert.equal((await fetch(`${httpBase}/auth/session`, { headers: { authorization: `Bearer ${tok1}` } })).status, 200);
    assert.equal((await fetch(`${httpBase}/auth/session`, { headers: { authorization: `Bearer ${tok2}` } })).status, 401);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
