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
