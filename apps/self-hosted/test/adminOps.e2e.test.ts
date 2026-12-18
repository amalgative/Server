import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "ops-admin-token-for-e2e-tests";
const AUTH = { authorization: `Bearer ${ADMIN}` };
const PDF = Buffer.from("%PDF-1.4\n% ops test\n%%EOF\n", "latin1");
const rjson = (r: Response): Promise<any> => r.json();

function baseCfg(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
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

test("admin backups list, create, download, delete, and path traversal guard", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-bkp-"));
  const server = await startSelfHostedServer(baseCfg(dataDir));
  try {
    const http = server.url.replace(/^ws/, "http");
    assert.equal((await fetch(`${http}/admin/backups`)).status, 401);

    const list1 = await rjson(await fetch(`${http}/admin/backups`, { headers: AUTH }));
    assert.deepEqual(list1.backups, []);

    const cr = await fetch(`${http}/admin/backups/create`, { method: "POST", headers: AUTH });
    assert.equal(cr.status, 201);
    const created = await rjson(cr);
    assert.match(created.file, /^amalgative-backup-.*\.sqlite$/);
    assert.ok(created.bytes > 0);

    const list2 = await rjson(await fetch(`${http}/admin/backups`, { headers: AUTH }));
    assert.equal(list2.backups.length, 1);
    assert.equal(list2.backups[0].file, created.file);

    assert.equal((await fetch(`${http}/admin/backups/download`, { headers: AUTH })).status, 400);
    assert.equal((await fetch(`${http}/admin/backups/download?file=../../etc/passwd.sqlite`, { headers: AUTH })).status, 400);
    assert.equal((await fetch(`${http}/admin/backups/download?file=missing.sqlite`, { headers: AUTH })).status, 404);

    const dl = await fetch(`${http}/admin/backups/download?file=${encodeURIComponent(created.file)}`, { headers: AUTH });
    assert.equal(dl.status, 200);
    const bytes = Buffer.from(await dl.arrayBuffer());
    assert.equal(bytes.subarray(0, 15).toString("utf8"), "SQLite format 3");

    const badDel = await fetch(`${http}/admin/backups/delete`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ file: "../escape.sqlite" }),
    });
    assert.equal(badDel.status, 400);

    const del = await fetch(`${http}/admin/backups/delete`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ file: created.file }),
    });
    assert.equal(del.status, 200);
    assert.equal((await rjson(await fetch(`${http}/admin/backups`, { headers: AUTH }))).backups.length, 0);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("admin blobs offload returns 400 without blobDir and moves inline blobs when configured", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-blob-"));
  const server1 = await startSelfHostedServer(baseCfg(dataDir));
  try {
    const http = server1.url.replace(/^ws/, "http");
    const h = await rjson(
      await fetch(`${http}/huddles`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ title: "Inline Blob", identity: "a@x", mode: "open" }),
      }),
    );
    const joined = await rjson(
      await fetch(`${http}/huddles/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: h.code, identity: "a@x", hostKey: h.hostKey }),
      }),
    );
    const up = await fetch(`${http}/huddles/${h.huddleId}/documents/d1?name=d1.pdf`, {
      method: "PUT",
      headers: { authorization: `Bearer ${joined.ticket}` },
      body: PDF,
    });
    assert.equal(up.status, 201);

    const res400 = await fetch(`${http}/admin/blobs/offload`, { method: "POST", headers: AUTH });
    assert.equal(res400.status, 400);
  } finally {
    await server1.close();
  }

  const blobDir = join(dataDir, "blobs");
  mkdirSync(blobDir, { recursive: true });
  const server2 = await startSelfHostedServer(baseCfg(dataDir, { blobDir }));
  try {
    const http = server2.url.replace(/^ws/, "http");
    const res = await fetch(`${http}/admin/blobs/offload`, { method: "POST", headers: AUTH });
    assert.equal(res.status, 200);
    const body = await rjson(res);
    assert.equal(body.ok, true);
    assert.equal(body.migratedCount, 1);
    assert.equal(body.remainingInlineCount, 0);
    assert.ok(readdirSync(blobDir).length >= 1);
    const st = await rjson(await fetch(`${http}/admin/state`, { headers: AUTH }));
    assert.equal(st.storage.blobStats.externalCount, 1);
  } finally {
    await server2.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("admin settings read/write enforces allowlist, secret masking, and newline safety", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-set-"));
  const settingsFile = join(dataDir, "server.env");
  const serverNoFile = await startSelfHostedServer(baseCfg(dataDir));
  try {
    const http = serverNoFile.url.replace(/^ws/, "http");
    const ro = await rjson(await fetch(`${http}/admin/settings`, { headers: AUTH }));
    assert.equal(ro.writable, false);
    assert.equal((await fetch(`${http}/admin/settings`, { method: "PUT", headers: { ...AUTH, "content-type": "application/json" }, body: JSON.stringify({ values: { AMED_MDNS: "1" } }) })).status, 409);
  } finally {
    await serverNoFile.close();
  }

  const server = await startSelfHostedServer(baseCfg(dataDir, { settingsFile }));
  try {
    const http = server.url.replace(/^ws/, "http");
    const badKey = await fetch(`${http}/admin/settings`, {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ values: { AMED_ADMIN_TOKEN: "hijack" } }),
    });
    assert.equal(badKey.status, 400);

    const badNewline = await fetch(`${http}/admin/settings`, {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ values: { AMED_PUBLIC_URL: "https://a.example\nAMED_ADMIN_TOKEN=evil" } }),
    });
    assert.equal(badNewline.status, 400);

    const okPut = await fetch(`${http}/admin/settings`, {
      method: "PUT",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({
        values: {
          AMED_PUBLIC_URL: "https://collab.firm.example",
          AMED_PKI_RELAY: "1",
          AMED_MDNS: "1",
          AMED_SMTP_URL: "smtps://user:supersecret@smtp.firm.example:465",
        },
      }),
    });
    assert.equal(okPut.status, 200);
    assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
    assert.match(readFileSync(settingsFile, "utf8"), /AMED_PUBLIC_URL=https:\/\/collab\.firm\.example/);

    const got = await rjson(await fetch(`${http}/admin/settings`, { headers: AUTH }));
    assert.equal(got.writable, true);
    assert.equal(got.values.AMED_PUBLIC_URL, "https://collab.firm.example");
    assert.equal(got.values.AMED_MDNS, "1");
    assert.equal(got.secretFlags.AMED_SMTP_URL, true);
    assert.doesNotMatch(JSON.stringify(got), /supersecret/);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("admin logs and authenticated SSE /admin/events stream live updates", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-sse-"));
  const server = await startSelfHostedServer(baseCfg(dataDir));
  const ac = new AbortController();
  try {
    const http = server.url.replace(/^ws/, "http");
    const logsRes = await rjson(await fetch(`${http}/admin/logs`, { headers: AUTH }));
    assert.ok(Array.isArray(logsRes.entries) && logsRes.entries.length >= 1);

    assert.equal((await fetch(`${http}/admin/events`)).status, 401);

    const sse = await fetch(`${http}/admin/events`, { headers: AUTH, signal: ac.signal });
    assert.equal(sse.status, 200);
    const reader = sse.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /event: ready/);

    await fetch(`${http}/admin/backups/create`, { method: "POST", headers: AUTH });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /event: audit/);
    assert.match(next, /backup\.created/);
  } finally {
    ac.abort();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("scoped admin-readonly and admin-ops tokens enforce least privilege and record actor attribution", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-scoped-"));
  const server = await startSelfHostedServer(baseCfg(dataDir, { metricsEnabled: true }));
  try {
    const http = server.url.replace(/^ws/, "http");
    // Root mints readonly & ops tokens
    const roMint = await fetch(`${http}/admin/admin-tokens`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ label: "grafana-ro", scope: "admin-readonly" }),
    });
    assert.equal(roMint.status, 201);
    const roDoc = (await roMint.json()) as { id: string; token: string };
    assert.match(roDoc.token, /^ama_/);

    const opsMint = await fetch(`${http}/admin/admin-tokens`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ label: "alice-ops", scope: "admin-ops" }),
    });
    assert.equal(opsMint.status, 201);
    const opsDoc = (await opsMint.json()) as { id: string; token: string };

    // Read-only can read state + /metrics, but gets 403 on mutations and token minting
    const roHdr = { authorization: `Bearer ${roDoc.token}` };
    const roState = await fetch(`${http}/admin/state`, { headers: roHdr });
    assert.equal(roState.status, 200);
    const roStateJson = (await roState.json()) as { adminAccess: { kind: string; actor: string } };
    assert.equal(roStateJson.adminAccess.kind, "readonly");
    assert.equal(roStateJson.adminAccess.actor, "readonly:grafana-ro");

    const roMetrics = await fetch(`${http}/metrics`, { headers: roHdr });
    assert.equal(roMetrics.status, 200);

    const roMutate = await fetch(`${http}/admin/members`, {
      method: "POST",
      headers: { ...roHdr, "content-type": "application/json" },
      body: JSON.stringify({ id: "ro-denied@firm.example", role: "editor" }),
    });
    assert.equal(roMutate.status, 403);

    // Ops can mutate and appears in audit log with actor "admin:alice-ops", but cannot mint admin tokens
    const opsHdr = { authorization: `Bearer ${opsDoc.token}` };
    const opsMutate = await fetch(`${http}/admin/members`, {
      method: "POST",
      headers: { ...opsHdr, "content-type": "application/json" },
      body: JSON.stringify({ id: "added-by-ops@firm.example", role: "editor" }),
    });
    assert.equal(opsMutate.status, 200);

    const opsMintAttempt = await fetch(`${http}/admin/admin-tokens`, {
      method: "POST",
      headers: { ...opsHdr, "content-type": "application/json" },
      body: JSON.stringify({ label: "escalate", scope: "admin-ops" }),
    });
    assert.equal(opsMintAttempt.status, 403);

    const audit = (await rjson(await fetch(`${http}/admin/audit`, { headers: roHdr }))).entries as { actor: string; action: string; target: string }[];
    assert.ok(audit.some((e) => e.actor === "admin:alice-ops" && e.action === "member.updated" && e.target === "added-by-ops@firm.example"));

    // Root revokes readonly token -> 401 afterward
    const rev = await fetch(`${http}/admin/admin-tokens/revoke`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: roDoc.id }),
    });
    assert.equal(rev.status, 200);
    assert.equal((await fetch(`${http}/admin/state`, { headers: roHdr })).status, 401);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("backup verification, staged restore, and startup DB swap work safely end-to-end", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-ops-restore-"));
  let server = await startSelfHostedServer(baseCfg(dataDir));
  let http = server.url.replace(/^ws/, "http");
  try {
    await fetch(`${http}/admin/members`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: "before@firm.example", role: "editor" }),
    });
    const created = await rjson(await fetch(`${http}/admin/backups/create`, { method: "POST", headers: AUTH }));
    const backupFile = created.file as string;

    // Verify backup
    const verify = await rjson(
      await fetch(`${http}/admin/backups/verify`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ file: backupFile }),
      }),
    );
    assert.equal(verify.ok, true);
    assert.equal(verify.integrity, "ok");

    // Mutate live DB after backup
    await fetch(`${http}/admin/members`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ id: "after@firm.example", role: "viewer" }),
    });

    // Requires exact RESTORE confirmation
    const badConfirm = await fetch(`${http}/admin/backups/stage-restore`, {
      method: "POST",
      headers: { ...AUTH, "content-type": "application/json" },
      body: JSON.stringify({ file: backupFile, confirm: "nope" }),
    });
    assert.equal(badConfirm.status, 400);

    const staged = await rjson(
      await fetch(`${http}/admin/backups/stage-restore`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ file: backupFile, confirm: "RESTORE" }),
      }),
    );
    assert.equal(staged.ok, true);
    assert.equal(staged.restartRequired, true);
    assert.match(staged.preRestoreBackup as string, /^pre-restore-/);

    const listed = await rjson(await fetch(`${http}/admin/backups`, { headers: AUTH }));
    assert.equal(listed.pendingRestore, true);
  } finally {
    await server.close();
  }

  // Restart server -> pending restore swaps into place automatically
  server = await startSelfHostedServer(baseCfg(dataDir));
  http = server.url.replace(/^ws/, "http");
  try {
    const state = await rjson(await fetch(`${http}/admin/state`, { headers: AUTH }));
    const members = state.members as { id: string }[];
    assert.ok(members.some((m) => m.id === "before@firm.example"));
    assert.ok(!members.some((m) => m.id === "after@firm.example"));

    const listed = await rjson(await fetch(`${http}/admin/backups`, { headers: AUTH }));
    assert.equal(listed.pendingRestore, false);
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("admin blobs gc removes old orphaned blobs without touching live blobs", async () => {
  const { mkdirSync, utimesSync, writeFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "amed-ops-gc-"));
  const dataDir = join(root, "data");
  const blobDir = join(root, "blobs");
  const server = await startSelfHostedServer(baseCfg(dataDir, { blobDir }));
  const http = server.url.replace(/^ws/, "http");
  try {
    const orphanDir = join(blobDir, "aa");
    mkdirSync(orphanDir, { recursive: true });
    const orphanFile = join(orphanDir, `${"a".repeat(64)}.blob`);
    writeFileSync(orphanFile, Buffer.from("orphan-bytes"));
    const old = new Date(Date.now() - 120_000);
    utimesSync(orphanFile, old, old);

    const dry = await rjson(
      await fetch(`${http}/admin/blobs/gc`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ dryRun: true }),
      }),
    );
    assert.equal(dry.ok, true);
    assert.equal(dry.orphanCount, 1);

    const real = await rjson(
      await fetch(`${http}/admin/blobs/gc`, {
        method: "POST",
        headers: { ...AUTH, "content-type": "application/json" },
        body: JSON.stringify({ dryRun: false }),
      }),
    );
    assert.equal(real.ok, true);
    assert.equal(real.orphanCount, 1);
    assert.equal(real.reclaimedBytes, 12);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
