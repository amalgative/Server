import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { loadConfig } from "../src/config.ts";
import { startSelfHostedServer } from "../src/server.ts";
import { siblingPath } from "../../../packages/protocol/test/siblingRepo.ts";

async function fakeSmtpRelay() {
  const got: Array<{ to: string[]; data: string }> = [];
  const srv = createServer((sock) => {
    let inData = false;
    let buf = "";
    let msg = { to: [] as string[], data: "" };
    sock.write("220 cross-suite-relay ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            got.push(msg);
            msg = { to: [], data: "" };
            sock.write("250 2.0.0 queued\r\n");
          } else {
            msg.data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO")) sock.write("250-cross-suite\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 cross-suite\r\n");
        else if (up.startsWith("MAIL FROM:")) sock.write("250 OK\r\n");
        else if (up.startsWith("RCPT TO:")) {
          msg.to.push(line.slice(8).trim());
          sock.write("250 OK\r\n");
        } else if (up === "DATA") {
          inData = true;
          sock.write("354 go ahead\r\n");
        } else if (up === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else {
          sock.write("250 OK\r\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, got, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function extractOtpCode(emailData: string): string {
  const m = /\b(\d{6})\b/.exec(emailData);
  assert.ok(m, `expected 6-digit OTP code in email body:\n${emailData}`);
  return m[1]!;
}

async function bundleSiblingModule<T = Record<string, unknown>>(
  entryFile: string,
  outDir: string,
  outName: string,
): Promise<T> {
  const outFile = join(outDir, outName);
  const serverRoot = dirname(dirname(dirname(dirname(pathToFileURL(import.meta.url).pathname))));
  await esbuild({
    entryPoints: [entryFile],
    outfile: outFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    nodePaths: [join(serverRoot, "node_modules")],
    logLevel: "silent",
  });
  return (await import(pathToFileURL(outFile).href)) as T;
}

test("real Redline, Draft, and Sequence client modules interoperate live against Amalgative Server", async (t) => {
  const draftAuthPath = siblingPath("amalgative_draft/src/net/serverAuth.ts");
  const draftSpacesPath = siblingPath("amalgative_draft/src/net/draftSpacesClient.ts");
  const seqInfoPath = siblingPath("amalgative_sequence/src/sync/serverInfo.ts");
  const seqPermsPath = siblingPath("amalgative_sequence/src/sync/permissionsApi.ts");
  const redlineAuthPath = siblingPath("amalgative_redline/src/ipc/serverAuthClient.ts");

  for (const p of [draftAuthPath, draftSpacesPath, seqInfoPath, seqPermsPath, redlineAuthPath]) {
    if (!existsSync(p)) {
      return t.skip(`sibling checkout missing (${p})`);
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "amed-cross-suite-"));
  const dataDir = join(tmpDir, "data");
  const relay = await fakeSmtpRelay();
  const adminToken = "cross-suite-admin-token-0123456789";
  const server = await startSelfHostedServer({
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir,
    adminToken,
    hostCode: "CROSS-HOST-CODE",
    smtpUrl: `smtp://127.0.0.1:${relay.port}`,
    mailFrom: '"Amalgative Test" <noreply@firm.example>',
    publicUrl: "http://127.0.0.1:8788",
    authMode: "optional",
    authEmail: true,
    pkiRelay: true,
    dev: true,
  });

  try {
    const httpBase = server.url.replace(/^ws/, "http");

    // 1. Draft real modules: serverAuth.ts + draftSpacesClient.ts
    const draftAuth = await bundleSiblingModule<{
      getServerAuthConfig: (url: string) => Promise<{ mode: string; emailEnabled: boolean }>;
      startEmailAuth: (url: string, email: string) => Promise<{ ok: boolean; challengeId: string; expiresAt: number }>;
      verifyEmailAuth: (url: string, req: { challengeId: string; email: string; code: string }) => Promise<{ ok: boolean; token: string; session: { identity: string } }>;
      getServerAuthSession: (url: string, token: string) => Promise<{ identity: string }>;
      logoutServerAuth: (url: string, token: string) => Promise<void>;
    }>(draftAuthPath, tmpDir, "draftAuth.mjs");

    const draftSpaces = await bundleSiblingModule<{
      createDraftSpace: (url: string, req: Record<string, unknown>) => Promise<{ spaceId: string; code: string; hostKey: string }>;
      joinDraftSpace: (url: string, req: Record<string, unknown>) => Promise<{ spaceId: string; role: string; ticket: string }>;
      getDraftSpace: (url: string, spaceId: string, ticket: string) => Promise<{ title: string; drawings: unknown[]; assets: unknown[] }>;
      createDraftSpaceDrawing: (url: string, spaceId: string, ticket: string, name: string) => Promise<{ drawingId: string; roomId: string }>;
      putDraftCheckpoint: (url: string, spaceId: string, drawingId: string, ticket: string, req: { branch: string; seq: number; snapshot: Record<string, unknown> }) => Promise<{ seq: number }>;
      getDraftCheckpoint: (url: string, spaceId: string, drawingId: string, ticket: string, branch?: string) => Promise<{ checkpoint: { seq: number; snapshot: Record<string, unknown> }; tailDeltas: number } | null>;
      uploadDraftSpaceAsset: (url: string, spaceId: string, ticket: string, asset: { name: string; bytes: Uint8Array; contentType?: string }) => Promise<{ assetId: string; sha256: string }>;
      fetchDraftSpaceAsset: (url: string, spaceId: string, assetId: string, ticket: string, cache?: Map<string, unknown>) => Promise<{ bytes: Uint8Array; fromCache: boolean }>;
      inviteToDraftSpace: (url: string, spaceId: string, ticket: string, req: { email: string; role: string }) => Promise<{ email: string }>;
      listDraftSpaceInvites: (url: string, spaceId: string, ticket: string) => Promise<{ invites: Array<{ email: string }> }>;
      removeDraftSpaceInvite: (url: string, spaceId: string, ticket: string, email: string) => Promise<{ removed: string }>;
      deleteDraftSpace: (url: string, spaceId: string, ticket: string) => Promise<{ deleted: boolean }>;
    }>(draftSpacesPath, tmpDir, "draftSpaces.mjs");

    const dCfg = await draftAuth.getServerAuthConfig(server.url);
    assert.equal(dCfg.mode, "optional");
    assert.equal(dCfg.emailEnabled, true);

    const dStart = await draftAuth.startEmailAuth(server.url, "architect@firm.example");
    assert.equal(dStart.ok, true);
    assert.equal(typeof dStart.expiresAt, "number");
    const dOtp = extractOtpCode(relay.got[relay.got.length - 1]!.data);
    const dVer = await draftAuth.verifyEmailAuth(server.url, {
      challengeId: dStart.challengeId,
      email: "architect@firm.example",
      code: dOtp,
    });
    assert.ok(dVer.token.startsWith("ams_"));
    assert.equal((await draftAuth.getServerAuthSession(server.url, dVer.token)).identity, "architect@firm.example");
    await draftAuth.logoutServerAuth(server.url, dVer.token);

    const created = await draftSpaces.createDraftSpace(server.url, {
      title: "Bridge Framing",
      identity: "architect@firm.example",
      hostCode: "CROSS-HOST-CODE",
    });
    const joined = await draftSpaces.joinDraftSpace(server.url, {
      code: created.code,
      identity: "architect@firm.example",
      hostKey: created.hostKey,
    });
    assert.equal(joined.role, "host");
    const dwg = await draftSpaces.createDraftSpaceDrawing(server.url, created.spaceId, joined.ticket, "Plan A1");
    await draftSpaces.putDraftCheckpoint(server.url, created.spaceId, dwg.drawingId, joined.ticket, {
      branch: "main",
      seq: 3,
      snapshot: { entities: [{ id: "e1", kind: "line" }] },
    });
    const gotCp = await draftSpaces.getDraftCheckpoint(server.url, created.spaceId, dwg.drawingId, joined.ticket, "main");
    assert.equal(gotCp?.checkpoint.seq, 3);

    const assetBytes = new TextEncoder().encode("DXF_XREF_SAMPLE");
    const asset = await draftSpaces.uploadDraftSpaceAsset(server.url, created.spaceId, joined.ticket, {
      name: "grid.dxf",
      bytes: assetBytes,
      contentType: "application/dxf",
    });
    const assetCache = new Map<string, unknown>();
    const fetch1 = await draftSpaces.fetchDraftSpaceAsset(server.url, created.spaceId, asset.assetId, joined.ticket, assetCache);
    assert.equal(fetch1.fromCache, false);
    assert.deepEqual(fetch1.bytes, assetBytes);
    const fetch2 = await draftSpaces.fetchDraftSpaceAsset(server.url, created.spaceId, asset.assetId, joined.ticket, assetCache);
    assert.equal(fetch2.fromCache, true);

    await draftSpaces.inviteToDraftSpace(server.url, created.spaceId, joined.ticket, { email: "eng@firm.example", role: "edit" });
    assert.equal((await draftSpaces.listDraftSpaceInvites(server.url, created.spaceId, joined.ticket)).invites.length, 1);
    await draftSpaces.removeDraftSpaceInvite(server.url, created.spaceId, joined.ticket, "eng@firm.example");

    const summaryBeforeDel = await draftSpaces.getDraftSpace(server.url, created.spaceId, joined.ticket);
    assert.equal(summaryBeforeDel.title, "Bridge Framing");
    assert.equal(summaryBeforeDel.drawings.length, 1);
    assert.equal(summaryBeforeDel.assets.length, 1);

    const diag = (await (await fetch(`${httpBase}/admin/diagnostics`, { headers: { authorization: `Bearer ${adminToken}` } })).json()) as {
      counts: { draftSpaces: number };
    };
    assert.equal(diag.counts.draftSpaces, 1);
    assert.equal((await draftSpaces.deleteDraftSpace(server.url, created.spaceId, joined.ticket)).deleted, true);

    // 2. Sequence real modules: serverInfo.ts + permissionsApi.ts
    const seqInfo = await bundleSiblingModule<{
      fetchServerInfo: (url: string) => Promise<{ ok: true; info: { version: string; pkiRelay?: { enabled: boolean }; schemas?: Record<string, string> } } | { error: string }>;
      startEmailAuth: (url: string, email: string) => Promise<{ ok: true; challengeId: string } | { error: string }>;
      verifyEmailAuth: (url: string, input: { challengeId: string; email: string; code: string }) => Promise<{ ok: true; token: string; session: { identity: string } } | { error: string }>;
      fetchAuthSession: (url: string, token: string) => Promise<{ ok: true; session: { identity: string } } | { error: string }>;
      logoutAuthSession: (url: string, token: string) => Promise<{ ok: true } | { error: string }>;
    }>(seqInfoPath, tmpDir, "seqInfo.mjs");

    const seqPerms = await bundleSiblingModule<{
      pushPermissionModel: (deps: { serverUrl: string; adminToken: string }, model: { assignments: unknown[]; dynamicViews: unknown[] }) => Promise<{ workspaceId: string; assignments: number } | { error: string }>;
      pullPermissionModel: (deps: { serverUrl: string; adminToken: string }) => Promise<{ workspaceId: string; model: { assignments: unknown[] } | null } | { error: string }>;
      listWorkspaceSheets: (deps: { serverUrl: string; adminToken: string }) => Promise<{ workspaceId: string; sheets: unknown[] } | { error: string }>;
    }>(seqPermsPath, tmpDir, "seqPerms.mjs");

    const sInfo = await seqInfo.fetchServerInfo(server.url);
    assert.ok("ok" in sInfo && sInfo.ok);
    assert.equal(sInfo.info.pkiRelay?.enabled, true);
    assert.equal(sInfo.info.schemas?.sequence, "1.4.0");

    const sStart = await seqInfo.startEmailAuth(server.url, "planner@firm.example");
    assert.ok("ok" in sStart && sStart.ok);
    const sOtp = extractOtpCode(relay.got[relay.got.length - 1]!.data);
    const sVer = await seqInfo.verifyEmailAuth(server.url, {
      challengeId: sStart.challengeId,
      email: "planner@firm.example",
      code: sOtp,
    });
    assert.ok("ok" in sVer && sVer.ok && sVer.token.startsWith("ams_"));
    const sSess = await seqInfo.fetchAuthSession(server.url, sVer.token);
    assert.ok("ok" in sSess && sSess.ok && sSess.session.identity === "planner@firm.example");
    const sOut = await seqInfo.logoutAuthSession(server.url, sVer.token);
    assert.ok("ok" in sOut && sOut.ok);

    const ownRes = await fetch(`${httpBase}/admin/owner-tokens`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Cross-Suite Sequence PM" }),
    });
    assert.equal(ownRes.status, 201);
    const { token: ownerToken } = (await ownRes.json()) as { token: string };
    const seqDeps = { serverUrl: server.url, adminToken: ownerToken };
    const pushed = await seqPerms.pushPermissionModel(seqDeps, { assignments: [], dynamicViews: [] });
    assert.ok(!("error" in pushed) && pushed.assignments === 0);
    const pulled = await seqPerms.pullPermissionModel(seqDeps);
    assert.ok(!("error" in pulled) && pulled.model !== null);
    const sheets = await seqPerms.listWorkspaceSheets(seqDeps);
    assert.ok(!("error" in sheets) && Array.isArray(sheets.sheets));

    // 3. Redline real module: serverAuthClient.ts
    const redlineAuth = await bundleSiblingModule<{
      fetchServerInfo: (base: string) => Promise<{ ok: true; value: { pkiRelay?: { enabled: boolean }; auth?: { emailEnabled: boolean } } } | { ok: false; message: string }>;
      fetchServerAuthConfig: (base: string) => Promise<{ ok: true; value: { mode: string; emailEnabled: boolean } } | { ok: false; message: string }>;
      startEmailAuth: (base: string, email: string) => Promise<{ ok: true; value: { challengeId: string; expiresInSec: number } } | { ok: false; message: string }>;
      verifyEmailAuth: (base: string, req: { challengeId: string; email: string; code: string }) => Promise<{ ok: true; value: { token: string; session: { identity: string } } } | { ok: false; message: string }>;
      fetchServerAuthSession: (base: string, token: string) => Promise<{ ok: true; value: { identity: string } } | { ok: false; message: string }>;
      logoutServerAuth: (base: string, token: string) => Promise<{ ok: true; value: { revoked: string } } | { ok: false; message: string }>;
    }>(redlineAuthPath, tmpDir, "redlineAuth.mjs");

    const rInfo = await redlineAuth.fetchServerInfo(httpBase);
    assert.equal(rInfo.ok, true);
    if (rInfo.ok) assert.equal(rInfo.value.pkiRelay?.enabled, true);
    const rCfg = await redlineAuth.fetchServerAuthConfig(httpBase);
    assert.equal(rCfg.ok, true);
    const rStart = await redlineAuth.startEmailAuth(httpBase, "reviewer@firm.example");
    assert.equal(rStart.ok, true);
    if (rStart.ok) {
      assert.equal(rStart.value.expiresInSec, 600);
      const rOtp = extractOtpCode(relay.got[relay.got.length - 1]!.data);
      const rVer = await redlineAuth.verifyEmailAuth(httpBase, {
        challengeId: rStart.value.challengeId,
        email: "reviewer@firm.example",
        code: rOtp,
      });
      assert.equal(rVer.ok, true);
      if (rVer.ok) {
        const rSess = await redlineAuth.fetchServerAuthSession(httpBase, rVer.value.token);
        assert.equal(rSess.ok, true);
        if (rSess.ok) assert.equal(rSess.value.identity, "reviewer@firm.example");
        const rOut = await redlineAuth.logoutServerAuth(httpBase, rVer.value.token);
        assert.equal(rOut.ok, true);
      }
    }
  } finally {
    await server.close();
    await relay.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
