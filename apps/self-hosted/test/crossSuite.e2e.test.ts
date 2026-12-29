import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION } from "@amalgative/protocol";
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

test("Sequence Wave C/D live presentation & Pin-Up vote sync relays over resourceCalendar sheetOp", { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-seq-pres-"));
  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: dir,
      AMED_ADMIN_TOKEN: "pres-admin-token",
      AMED_JOIN_CODE: "pres-join",
      AMED_DEV: "1",
    }),
  );
  const httpUrl = server.url.replace(/^ws/, "http");
  // Author a workspace permission model so Sequence clients receive full sheet grants
  // (including resourceCalendar used by Wave C/D live presentation & Pin-Up vote sync).
  const permRes = await fetch(`${httpUrl}/admin/permissions`, {
    method: "PUT",
    headers: { authorization: "Bearer pres-admin-token", "content-type": "application/json" },
    body: JSON.stringify({
      assignments: [
        { id: "a1", principal: { kind: "user", id: "presenter@firm.example" }, role: "owner", scope: "workspace", objectId: "" },
        { id: "a2", principal: { kind: "user", id: "viewer@firm.example" }, role: "editor", scope: "workspace", objectId: "" },
      ],
      groups: [],
      dynamicViews: [],
    }),
  });
  assert.equal(permRes.status, 200);

  const openWs = async (clientId: string, identity?: string) => {
    const ws = new WebSocket(server.url);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    const welcome = new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("timeout waiting for welcome")), 5000);
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString()) as { t: string; message?: string };
        if (m.t === "welcome") {
          clearTimeout(t);
          res();
        } else if (m.t === "error") {
          clearTimeout(t);
          rej(new Error(m.message || "ws error"));
        }
      });
    });
    ws.send(
      JSON.stringify({
        t: "hello",
        protocol: PROTOCOL_VERSION,
        schemaVersion: SCHEMA_VERSION,
        room: "project:studio-pinup",
        clientId,
        token: "pres-join",
        ...(identity ? { identity } : {}),
        presence: { name: clientId, color: "#08c" },
      }),
    );
    await welcome;
    return ws;
  };

  let wsA: WebSocket | null = null;
  let wsB: WebSocket | null = null;
  try {
    wsA = await openWs("presenter", "presenter@firm.example");
    wsB = await openWs("viewer", "viewer@firm.example");

    const received = new Promise<{ ops: Array<{ kind: string; resourceId?: string; value?: { exceptions?: Array<{ name?: string }> } }> }>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for relayed sheetOp")), 5000);
      wsB!.on("message", (d) => {
        const m = JSON.parse(d.toString()) as { t: string; ops?: Array<{ kind: string; resourceId?: string; value?: { exceptions?: Array<{ name?: string }> } }> };
        if (m.t === "sheetOp" && m.ops?.some((o) => o.resourceId === "__presentation__")) {
          clearTimeout(t);
          resolve({ ops: m.ops });
        }
      });
    });

    const payload = JSON.stringify({
      presenterId: "presenter",
      presenterName: "Lead Designer",
      slideIndex: 2,
      slideId: "slide-entry",
      updatedAt: 1700000000000,
      active: true,
      votes: { alice: "A", bob: "B", carol: "A" },
    });

    wsA.send(
      JSON.stringify({
        t: "sheetOp",
        ops: [
          {
            kind: "resourceCalendar",
            sheetId: "studio-pinup",
            resourceId: "__presentation__",
            value: {
              base: null,
              exceptions: [{ date: "2000-01-01", name: payload, working: true }],
            },
            ts: 1,
            author: "presenter#s1#a1b2c3d4",
          },
        ],
      }),
    );

    const got = await received;
    const op = got.ops.find((o) => o.resourceId === "__presentation__");
    assert.ok(op);
    assert.equal(op.kind, "resourceCalendar");
    const decoded = JSON.parse(op.value!.exceptions![0]!.name!) as { slideIndex: number; votes: Record<string, string> };
    assert.equal(decoded.slideIndex, 2);
    assert.equal(decoded.votes.alice, "A");
  } finally {
    wsA?.close();
    wsB?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real Redline signRequestsClient, Redline resumableUpload, and Draft uploadDraftSpaceAssetResumable run live on v0.2.12", async (t) => {
  const redlineSignPath = siblingPath("amalgative_redline/src/ipc/signRequestsClient.ts");
  const redlineResumablePath = siblingPath("amalgative_redline/src/ipc/resumableUpload.ts");
  const redlineAuthPath = siblingPath("amalgative_redline/src/ipc/serverAuthClient.ts");
  const draftSpacesPath = siblingPath("amalgative_draft/src/net/draftSpacesClient.ts");
  const draftAuthPath = siblingPath("amalgative_draft/src/net/serverAuth.ts");
  const seqInfoPath = siblingPath("amalgative_sequence/src/sync/serverInfo.ts");

  for (const p of [redlineSignPath, redlineResumablePath, redlineAuthPath, draftSpacesPath, draftAuthPath, seqInfoPath]) {
    if (!existsSync(p)) {
      return t.skip(`sibling checkout missing (${p})`);
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "amed-xsuite-0212-"));
  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: join(tmpDir, "data"),
      AMED_ADMIN_TOKEN: "xs12-admin",
      AMED_HOST_CODE: "xs12-host",
      AMED_DEV: "1",
    }),
  );

  try {
    const httpBase = server.url.replace(/^ws/, "http");
    const admin = { authorization: "Bearer xs12-admin", "content-type": "application/json" };

    // 1. Real /info checks across all 3 apps
    const rAuth = await bundleSiblingModule<{
      fetchServerInfo: (base: string) => Promise<{ ok: true; value: { connectUri?: string; signRequests?: { enabled: boolean }; resumableUploads?: { enabled: boolean } } } | { ok: false; message: string }>;
    }>(redlineAuthPath, tmpDir, "rAuth12.mjs");
    const dAuth = await bundleSiblingModule<{
      fetchServerInfo: (base: string) => Promise<{ connectUri?: string; resumableUploads?: { enabled: boolean } }>;
    }>(draftAuthPath, tmpDir, "dAuth12.mjs");
    const sInfo = await bundleSiblingModule<{
      fetchServerInfo: (base: string) => Promise<{ ok: true; info: { connectUri?: string; signRequests?: { enabled: boolean }; resumableUploads?: { enabled: boolean } } } | { error: string }>;
    }>(seqInfoPath, tmpDir, "sInfo12.mjs");

    const ri = await rAuth.fetchServerInfo(httpBase);
    assert.equal(ri.ok, true);
    if (ri.ok) {
      assert.ok(String(ri.value.connectUri ?? "").startsWith("amalgative://connect?"));
      assert.equal(ri.value.signRequests?.enabled, true);
      assert.equal(ri.value.resumableUploads?.enabled, true);
    }
    const di = await dAuth.fetchServerInfo(httpBase);
    assert.ok(String(di.connectUri ?? "").startsWith("amalgative://connect?"));
    assert.equal(di.resumableUploads?.enabled, true);

    const si = await sInfo.fetchServerInfo(httpBase);
    assert.ok("ok" in si && si.ok);
    assert.ok(String(si.info.connectUri ?? "").startsWith("amalgative://connect?"));
    assert.equal(si.info.signRequests?.enabled, true);
    assert.equal(si.info.resumableUploads?.enabled, true);

    // 2. Redline real signRequestsClient.ts
    const signMod = await bundleSiblingModule<{
      createServerSignRequest: (input: Record<string, unknown>) => Promise<{
        ok: true;
        value: {
          envelope: { id: string; status: string; signers: { id: string }[] };
          manageKey: string;
          signerTokens: Record<string, string>;
        };
      } | { ok: false; code: string; message: string }>;
      fetchServerSignRequest: (server: string, reqId: string) => Promise<{ ok: true; value: { envelope: { status: string } } } | { ok: false; message: string }>;
      postServerSignRequestEvent: (opts: Record<string, unknown>) => Promise<{ ok: true; value: { envelope: { status: string } } } | { ok: false; code: string; status: number }>;
      deleteServerSignRequest: (opts: Record<string, unknown>) => Promise<{ ok: true } | { ok: false; message: string }>;
    }>(redlineSignPath, tmpDir, "rSign12.mjs");

    const cr = await signMod.createServerSignRequest({
      server: httpBase,
      title: "Cross-Suite IFC Approval",
      documentName: "ifc-set.pdf",
      documentSha256: "a".repeat(64),
      createdBy: "lead@firm.example",
      routingOrder: "sequential",
      hostCode: "xs12-host",
      signers: [
        { name: "Alice", email: "alice@firm.example", role: "SE" },
        { name: "Bob", email: "bob@firm.example", role: "Arch" },
      ],
    });
    if (!cr.ok) assert.fail(cr.message);
    const reqId = cr.value.envelope.id;
    const s1 = cr.value.envelope.signers[0]!.id;
    const s2 = cr.value.envelope.signers[1]!.id;

    const fetched = await signMod.fetchServerSignRequest(httpBase, reqId);
    assert.equal(fetched.ok, true);

    const ooo = await signMod.postServerSignRequestEvent({
      server: httpBase,
      reqId,
      signerId: s2,
      action: "signed",
      token: cr.value.signerTokens[s2],
    });
    assert.equal(ooo.ok, false);
    if (!ooo.ok) assert.equal(ooo.code, "not_current_signer");

    const e1 = await signMod.postServerSignRequestEvent({
      server: httpBase,
      reqId,
      signerId: s1,
      action: "signed",
      token: cr.value.signerTokens[s1],
    });
    assert.equal(e1.ok, true);

    const e2 = await signMod.postServerSignRequestEvent({
      server: httpBase,
      reqId,
      signerId: s2,
      action: "signed",
      token: cr.value.signerTokens[s2],
      signedSha256: "b".repeat(64),
    });
    assert.equal(e2.ok, true);
    if (e2.ok) assert.equal(e2.value.envelope.status, "completed");

    const del = await signMod.deleteServerSignRequest({ server: httpBase, reqId, manageKey: cr.value.manageKey });
    assert.equal(del.ok, true);

    // 3. Redline real resumableUpload.ts against Plan Room
    const prCreateResp = await fetch(`${httpBase}/planrooms`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({ title: "Resumable PR", identity: "lead@firm.example", hostCode: "xs12-host" }),
    });
    assert.equal(prCreateResp.status, 201);
    const prRes = (await prCreateResp.json()) as { planroomId: string; code: string; hostKey: string };
    const prJoinResp = await fetch(`${httpBase}/planrooms/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: prRes.code, identity: "lead@firm.example", hostKey: prRes.hostKey }),
    });
    assert.equal(prJoinResp.status, 200);
    const prJoin = (await prJoinResp.json()) as { ticket: string };
    assert.ok(prJoin.ticket);

    const resUp = await bundleSiblingModule<{
      resumableUpload: (opts: Record<string, unknown>) => Promise<{ kind: string; diagnostics?: { chunkCount: number }; message?: string }>;
    }>(redlineResumablePath, tmpDir, "rResUp12.mjs");

    const pdfBytes = new Uint8Array(200_000);
    pdfBytes.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
    for (let i = 16; i < pdfBytes.length; i += 97) pdfBytes[i] = i % 251;
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");

    const rUpOut = await resUp.resumableUpload({
      baseUrl: httpBase,
      bearerToken: prJoin.ticket,
      target: "planroom",
      targetId: prRes.planroomId,
      bytes: pdfBytes,
      sha256: pdfSha,
      name: "sheet-a101.pdf",
      chunkSizeBytes: 64 * 1024,
    });
    assert.equal(rUpOut.kind, "completed", rUpOut.message ?? "resumableUpload failed");
    assert.ok((rUpOut.diagnostics?.chunkCount ?? 0) >= 3);

    // 4. Draft real uploadDraftSpaceAssetResumable against Draft Space
    const dsMod = await bundleSiblingModule<{
      createDraftSpace: (s: string, r: Record<string, unknown>) => Promise<{ spaceId: string; code: string; hostKey: string }>;
      joinDraftSpace: (s: string, r: Record<string, unknown>) => Promise<{ ticket: string }>;
      uploadDraftSpaceAssetResumable: (s: string, sid: string, t: string, asset: { name: string; bytes: Uint8Array; contentType?: string }) => Promise<{ assetId: string; sha256: string }>;
      fetchDraftSpaceAsset: (s: string, sid: string, aid: string, t: string) => Promise<{ bytes: Uint8Array }>;
    }>(draftSpacesPath, tmpDir, "dSpaces12.mjs");

    const ds = await dsMod.createDraftSpace(server.url, { title: "Resumable DS", identity: "lead@firm.example", hostCode: "xs12-host" });
    const dj = await dsMod.joinDraftSpace(server.url, { code: ds.code, identity: "lead@firm.example", hostKey: ds.hostKey });
    const xrefBytes = new Uint8Array(120_000).fill(42);
    const upAsset = await dsMod.uploadDraftSpaceAssetResumable(server.url, ds.spaceId, dj.ticket, {
      name: "site-xref.dxf",
      bytes: xrefBytes,
      contentType: "application/dxf",
    });
    const gotAsset = await dsMod.fetchDraftSpaceAsset(server.url, ds.spaceId, upAsset.assetId, dj.ticket);
    assert.equal(gotAsset.bytes.byteLength, xrefBytes.byteLength);
    assert.equal(createHash("sha256").update(gotAsset.bytes).digest("hex"), upAsset.sha256);

    // 5. Redline v0.9.29 & Sequence v0.9.40 fetchMySpaces + Redline mail-share resumableUpload
    const rlSpacesMod = await bundleSiblingModule<{
      fetchMySpaces: (b: string, t: string) => Promise<{ ok: true; value: { planrooms: Array<{ id: string }>; draftSpaces: Array<{ id: string }> } } | { ok: false; message: string }>;
    }>(redlineAuthPath, tmpDir, "rAuth15.mjs");
    const rlSpaces = await rlSpacesMod.fetchMySpaces(httpBase, "xs12-admin");
    assert.equal(rlSpaces.ok, true);
    if (rlSpaces.ok) {
      assert.ok(rlSpaces.value.planrooms.some((p) => p.id === prRes.planroomId));
      assert.ok(rlSpaces.value.draftSpaces.some((s) => s.id === ds.spaceId));
    }
    const sqSpacesMod = await bundleSiblingModule<{
      fetchMySpaces: (b: string, t: string) => Promise<{ ok: true; spaces: Array<{ id: string; kind?: string; label?: string }> } | { error: string }>;
    }>(seqInfoPath, tmpDir, "sqInfo15.mjs");
    const sqSpaces = await sqSpacesMod.fetchMySpaces(httpBase, "xs12-admin");
    assert.ok("ok" in sqSpaces && sqSpaces.ok);
    if ("ok" in sqSpaces && sqSpaces.ok) {
      assert.ok(sqSpaces.spaces.some((s) => s.id === prRes.planroomId && s.kind === "planroom"));
      assert.ok(sqSpaces.spaces.some((s) => s.id === ds.spaceId && s.kind === "draft_space"));
    }
    const mailBytes = new TextEncoder().encode("MAIL_OFFLOAD_PAYLOAD");
    const mailSha = createHash("sha256").update(mailBytes).digest("hex");
    const mailUp = await resUp.resumableUpload({
      baseUrl: httpBase,
      bearerToken: "xs12-admin",
      target: "mail-share",
      bytes: mailBytes,
      sha256: mailSha,
      name: "shared-spec.txt",
      contentType: "text/plain",
      chunkSizeBytes: 1024,
    });
    assert.equal(mailUp.kind, "completed", mailUp.message ?? "mail-share resumableUpload failed");
  } finally {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("real Amalgative Record server-client interoperates live against Amalgative Server", async (t) => {
  const recordClientPath = siblingPath("amalgative_record/src/ipc/server-client.ts");
  const recordStorePath = siblingPath("amalgative_record/src/docs/store.ts");
  const recordSnapshotPath = siblingPath("amalgative_record/src/log/snapshot.ts");
  for (const p of [recordClientPath, recordStorePath, recordSnapshotPath]) {
    if (!existsSync(p)) {
      t.skip(`sibling repo missing: ${p}`);
      return;
    }
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "amed-record-e2e-"));
  const dataDir = join(tmpDir, "data");
  const blobDir = join(tmpDir, "blobs");
  const clientMod = await bundleSiblingModule<{
    discoverServer: (conn: { baseUrl: string; token?: string; hostCode?: string }) => Promise<{
      reachable: boolean;
      version: string | null;
      services: Record<string, boolean>;
      signRequestsEnabled: boolean;
      recordSyncEnabled: boolean;
      mailDavEnabled: boolean;
      deepLinksEnabled: boolean;
    }>;
    syncEventLog: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      workspace: string,
      localEvents: unknown[],
      sinceCursor?: string | null,
    ) => Promise<{
      ok: boolean;
      pushed: number;
      pulled: Array<{ id: string; payload: unknown }>;
      alreadyHeld: number;
      conflicting: string[];
      rejected: string[];
      serverCursor: string | null;
      error: string | null;
    }>;
    CachedRemoteDocStore: new (
      local: { put(blob: Blob, hint?: string): Promise<{ id: string; type: string; size: number }>; get(id: string): Promise<Blob | null>; list(): Promise<unknown[]> },
      conn: { baseUrl: string; token?: string; hostCode?: string },
      workspace: string,
    ) => { put(blob: Blob, hint?: string): Promise<{ id: string; type: string; size: number }>; get(id: string): Promise<Blob | null> };
    createSignRequest: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      input: { title: string; documentName: string; documentSha256: string; createdBy: string; signers: Array<{ name: string; email: string }> },
    ) => Promise<{ ok: boolean; envelope: { id: string } | null; manageKey: string | null; openSignUrl: string | null }>;
    getSignRequest: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      reqId: string,
      opts?: { manageKey?: string },
    ) => Promise<{ ok: boolean; envelope: { id: string; status: string } | null; nextEligibleSignerIds: string[] }>;
    sha256Hex: (bytes: Uint8Array) => Promise<string>;
    createPortalLink: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      workspace: string,
      input: { job: string; binding: string; expires: string },
    ) => Promise<{ ok: boolean; link: { id: string; workspace: string; job: string; binding: string; expires: string; revoked: string | null; openCount: number } | null; token: string | null; portalUrl: string | null; error: string | null }>;
    listPortalLinks: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      workspace: string,
    ) => Promise<{ ok: boolean; links: Array<Record<string, unknown>>; error: string | null }>;
    revokePortalLink: (
      conn: { baseUrl: string; token?: string; hostCode?: string },
      workspace: string,
      id: string,
    ) => Promise<{ ok: boolean; id: string | null; revoked: string | null; error: string | null }>;
    parseInboundDeepLink: (search: string) => { kind: "record_job"; id: string; label?: string } | null;
    davFeedUrls: (baseUrl: string) => { caldavUrl: string; carddavUrl: string };
  }>(recordClientPath, tmpDir, "recordServerClient.mjs");

  const storeMod = await bundleSiblingModule<{
    MemoryDocs: new () => { put(blob: Blob, hint?: string): Promise<{ id: string; type: string; size: number }>; get(id: string): Promise<Blob | null>; list(): Promise<unknown[]> };
  }>(recordStorePath, tmpDir, "recordDocStore.mjs");

  const snapshotMod = await bundleSiblingModule<{
    buildLogCheckpoint: (events: unknown[]) => { format: string; version: number; eventCount: number; lastEventId: string | null; frontier: Record<string, number>; digest: string };
    verifyLogCheckpoint: (events: unknown[], cp: unknown) => { ok: boolean; reason: string | null; matchedCount: number; tailEvents: unknown[]; unseenCount: number };
  }>(recordSnapshotPath, tmpDir, "recordSnapshot.mjs");

  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: dataDir,
      AMED_BLOB_DIR: blobDir,
      AMED_ADMIN_TOKEN: "rec-admin",
      AMED_HOST_CODE: "rec-host-secret",
      AMED_DEV: "1",
    }),
  );
  const httpBase = server.url.replace(/^ws/, "http");
  const conn = { baseUrl: httpBase, hostCode: "rec-host-secret" };
  const adminHdr = { authorization: "Bearer rec-admin", "content-type": "application/json" };
  const ws = "ws-acme";

  try {
    // 1. Discovery reports services.record: true and signRequests.enabled: true
    const caps = await clientMod.discoverServer(conn);
    assert.equal(caps.reachable, true);
    assert.equal(caps.services.record, true);
    assert.equal(caps.recordSyncEnabled, true);
    assert.equal(caps.signRequestsEnabled, true);
    assert.equal(caps.mailDavEnabled, true);
    assert.equal(caps.deepLinksEnabled, true);

    // 2. Auth guard refuses unauthenticated call when hostCode is set
    const unauth = await fetch(`${httpBase}/record/workspaces/${ws}/events/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspace: ws, events: [] }),
    });
    assert.equal(unauth.status, 403);

    // 3. Two devices sync disjoint events via append-only union
    const evA1 = {
      id: "dev-a:1",
      workspace: ws,
      device: "dev-a",
      clock: 1,
      wallClock: "2026-12-25T10:00:00Z",
      deps: [],
      seenAt: {},
      actor: "alice@acme.example",
      subject: "contact/c1",
      type: "contact.added",
      payload: {
        contact: "c1",
        name: "Maya Concrete",
        company: "Maya Concrete LLC",
        trade: "Concrete",
        email: "maya@concrete.example",
        phone: "503-555-0100",
        ccb: "123456",
      },
    };
    const evB1 = {
      id: "dev-b:1",
      workspace: ws,
      device: "dev-b",
      clock: 1,
      wallClock: "2026-12-25T10:01:00Z",
      deps: [],
      seenAt: {},
      actor: "bob@acme.example",
      subject: "job/j-42",
      type: "record.deadline.recorded",
      payload: {
        process: "lien_notice",
        title: "OR Right to Lien Notice",
        deadline: "2027-01-12",
        escalation: "2027-01-08",
        authority: "ORS 87.021",
      },
    };
    const evB2 = {
      id: "dev-b:2",
      workspace: ws,
      device: "dev-b",
      clock: 2,
      wallClock: "2026-12-25T10:02:00Z",
      deps: ["dev-a:1"],
      seenAt: { "dev-a": 1 },
      actor: "bob@acme.example",
      subject: "contact/c1",
      type: "contact.updated",
      payload: {
        contact: "c1",
        phone: "503-555-0199",
      },
    };

    const syncA1 = await clientMod.syncEventLog(conn, ws, [evA1]);
    assert.equal(syncA1.ok, true, syncA1.error ?? "");
    assert.equal(syncA1.pushed, 1);
    assert.equal(syncA1.pulled.length, 0);
    assert.ok(syncA1.serverCursor);

    const syncB1 = await clientMod.syncEventLog(conn, ws, [evB1, evB2]);
    assert.equal(syncB1.ok, true, syncB1.error ?? "");
    assert.equal(syncB1.pushed, 2);
    assert.deepEqual(syncB1.pulled.map((e) => e.id), ["dev-a:1"]);

    // Device A pulls delta using sinceCursor
    const syncA2 = await clientMod.syncEventLog(conn, ws, [evA1], syncA1.serverCursor);
    assert.equal(syncA2.ok, true);
    assert.equal(syncA2.pushed, 0);
    assert.deepEqual(syncA2.pulled.map((e) => e.id).sort(), ["dev-b:1", "dev-b:2"]);

    // Tampered duplicate id never overwrites server's stored event and surfaces conflict
    const tamperedA1 = { ...evA1, payload: { ...evA1.payload, name: "EVIL OVERWRITE" } };
    const syncTamper = await clientMod.syncEventLog(conn, ws, [tamperedA1]);
    assert.equal(syncTamper.ok, true);
    assert.equal(syncTamper.pushed, 0);
    assert.deepEqual(syncTamper.conflicting, ["dev-a:1"]);

    // Tampered duplicate also surfaces conflict during incremental sync (sinceCursor at tip)
    const syncTamperInc = await clientMod.syncEventLog(conn, ws, [tamperedA1], syncB1.serverCursor);
    assert.equal(syncTamperInc.ok, true);
    assert.equal(syncTamperInc.pushed, 0);
    assert.deepEqual(syncTamperInc.conflicting, ["dev-a:1"]);

    // 4. CachedRemoteDocStore round-trips bytes across two empty-cache devices via AMED_BLOB_DIR
    const docBytes = new TextEncoder().encode("RECORD_SIGNED_WAIVER_PDF_BYTES_0123456789");
    const docBlob = new Blob([docBytes], { type: "application/pdf" });
    const deviceA = new clientMod.CachedRemoteDocStore(new storeMod.MemoryDocs(), conn, ws);
    const stored = await deviceA.put(docBlob, "conditional-waiver.pdf");
    const deviceBLocal = new storeMod.MemoryDocs();
    assert.equal(await deviceBLocal.get(stored.id), null);
    const deviceB = new clientMod.CachedRemoteDocStore(deviceBLocal, conn, ws);
    const fetched = await deviceB.get(stored.id);
    assert.ok(fetched);
    assert.deepEqual(new Uint8Array(await fetched.arrayBuffer()), docBytes);
    // Cached locally on device B after remote read
    assert.ok(await deviceBLocal.get(stored.id));

    // 5. Signing envelopes remain compatible with Record's createSignRequest / getSignRequest
    const sha = await clientMod.sha256Hex(docBytes);
    const sr = await clientMod.createSignRequest(conn, {
      title: "Pay App #4 Waiver",
      documentName: "conditional-waiver.pdf",
      documentSha256: sha,
      createdBy: "alice@acme.example",
      signers: [{ name: "Maya", email: "maya@concrete.example" }],
    });
    assert.equal(sr.ok, true);
    assert.ok(sr.envelope?.id);
    assert.ok(sr.manageKey);
    const polled = await clientMod.getSignRequest(conn, sr.envelope.id, { manageKey: sr.manageKey });
    assert.equal(polled.ok, true);
    assert.equal(polled.nextEligibleSignerIds.length, 1);

    // 6. Deep links /open/resource?kind=record_job & record_workspace + Record helpers
    const openHtml = await (await fetch(`${httpBase}/open/resource?kind=record_job&id=j-42&label=Job%2042`)).text();
    assert.match(openHtml, /Amalgative Record/);
    assert.match(openHtml, /amalgative-record:\/\/open\?/);
    assert.match(openHtml, /amalgative:\/\/open\?/);

    const openWsHtml = await (await fetch(`${httpBase}/open/resource?kind=record_workspace&id=${ws}`)).text();
    assert.match(openWsHtml, /Record Workspace/);
    assert.match(openWsHtml, /amalgative-record:\/\/open\?/);

    const parsedDl = clientMod.parseInboundDeepLink("?kind=record_job&id=j-42&label=Job%2042&server=https://evil.example");
    assert.deepEqual(parsedDl, { kind: "record_job", id: "j-42", label: "Job 42" });

    const feeds = clientMod.davFeedUrls(httpBase);
    assert.equal(feeds.caldavUrl, `${httpBase}/caldav/team/`);
    assert.equal(feeds.carddavUrl, `${httpBase}/carddav/directory/`);

    // 7. CalDAV & CardDAV feeds include synced Record deadlines, escalations, and merged contacts
    const calXml = await (
      await fetch(feeds.caldavUrl, { method: "REPORT", headers: { authorization: "Bearer rec-admin" } })
    ).text();
    assert.ok(calXml.includes("amalgative-rec-deadline-lien_notice-job_j-42@amalgative"));
    assert.ok(calXml.includes("SUMMARY:[Deadline] OR Right to Lien Notice"));
    assert.ok(calXml.includes("DTSTART;VALUE=DATE:20270112"));
    assert.ok(calXml.includes("amalgative-rec-escalation-lien_notice-job_j-42@amalgative"));
    assert.ok(calXml.includes("SUMMARY:[Chase] OR Right to Lien Notice"));
    assert.ok(calXml.includes("DTSTART;VALUE=DATE:20270108"));

    const cardXml = await (
      await fetch(feeds.carddavUrl, { method: "REPORT", headers: { authorization: "Bearer rec-admin" } })
    ).text();
    assert.ok(cardXml.includes("amalgative-rec-contact-c1"));
    assert.ok(cardXml.includes("FN:Maya Concrete"));
    assert.ok(cardXml.includes("TEL;TYPE=WORK:503-555-0199"));
    assert.ok(cardXml.includes("ORG:Maya Concrete LLC"));
    assert.ok(cardXml.includes("NOTE:CCB #123456"));
    assert.ok(!cardXml.includes("EVIL OVERWRITE"));

    // 8. Admin Record Workspaces API & JSONL export verified via Record's real log checkpoint
    const adminWs = (await (await fetch(`${httpBase}/admin/record-workspaces`, { headers: adminHdr })).json()) as {
      workspaces: Array<{ workspace: string; eventCount: number; blobCount: number; blobBytes: number }>;
    };
    const hit = adminWs.workspaces.find((w) => w.workspace === ws);
    assert.ok(hit);
    assert.equal(hit.eventCount, 3);
    assert.equal(hit.blobCount, 1);
    assert.equal(hit.blobBytes, docBytes.byteLength);

    const exportRes = await fetch(`${httpBase}/admin/record-workspaces/${ws}/export`, { headers: adminHdr });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get("content-type") ?? "", /application\/x-ndjson/);
    const exportedLines = (await exportRes.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(exportedLines.length, 3);
    const cp = snapshotMod.buildLogCheckpoint(exportedLines);
    const verified = snapshotMod.verifyLogCheckpoint(exportedLines, cp);
    assert.equal(verified.ok, true, verified.reason ?? "");
    assert.equal(verified.matchedCount, 3);
    assert.equal(verified.tailEvents.length, 0);

    // 8.5 Scoped external portal links via Record's real client functions (§8.1/§8.2)
    const portalUnknown = await fetch(`${httpBase}/record/portal/recp_does_not_exist`);
    assert.equal(portalUnknown.status, 404);
    assert.equal(((await portalUnknown.json()) as { reason: string }).reason, "unknown");

    const createdPortal = await clientMod.createPortalLink(conn, ws, {
      job: "j-42",
      binding: "owner-1",
      expires: "2099-12-31",
    });
    assert.equal(createdPortal.ok, true, createdPortal.error ?? "");
    assert.ok(createdPortal.token?.startsWith("recp_"));
    assert.ok(createdPortal.portalUrl?.endsWith(`/record/portal/${createdPortal.token}`));
    assert.ok(createdPortal.link?.id);

    const portalList = await clientMod.listPortalLinks(conn, ws);
    assert.equal(portalList.ok, true, portalList.error ?? "");
    assert.equal(portalList.links.length, 1);
    assert.equal(portalList.links[0]!.token, undefined);
    assert.equal(portalList.links[0]!.tokenHash, undefined);

    const portalOpenJson = await fetch(`${httpBase}/record/portal/${createdPortal.token}`);
    assert.equal(portalOpenJson.status, 200);
    const portalBody = (await portalOpenJson.json()) as { ok: boolean; events: Array<{ subject: string }>; link: { openCount: number } };
    assert.equal(portalBody.ok, true);
    assert.equal(portalBody.link.openCount, 1);
    assert.equal(portalBody.events.length, 1);
    assert.equal(portalBody.events[0]!.subject, "job/j-42");

    const portalWrongScope = await fetch(`${httpBase}/record/portal/${createdPortal.token}?job=j-other`);
    assert.equal(portalWrongScope.status, 403);
    assert.equal(((await portalWrongScope.json()) as { reason: string }).reason, "wrong-scope");

    const portalOpenHtml = await fetch(`${httpBase}/record/portal/${createdPortal.token}`, { headers: { accept: "text/html" } });
    assert.equal(portalOpenHtml.status, 200);
    assert.match(await portalOpenHtml.text(), /Record Portal — j-42/);

    const expPortal = await clientMod.createPortalLink(conn, ws, {
      job: "j-42",
      binding: "sub-old",
      expires: "2020-01-01",
    });
    assert.equal(expPortal.ok, true, expPortal.error ?? "");
    assert.ok(expPortal.link?.id && expPortal.token);
    const expRes = await fetch(`${httpBase}/record/portal/${expPortal.token}`);
    assert.equal(expRes.status, 410);
    assert.equal(((await expRes.json()) as { reason: string }).reason, "expired");

    // Revoking an already-expired link via Record client still reports "revoked" first
    const revRes = await clientMod.revokePortalLink(conn, ws, expPortal.link.id);
    assert.equal(revRes.ok, true, revRes.error ?? "");
    const revCheck = await fetch(`${httpBase}/record/portal/${expPortal.token}`);
    assert.equal(revCheck.status, 410);
    assert.equal(((await revCheck.json()) as { reason: string }).reason, "revoked");

    // 8.6 Admin portal links list & one-click revoke
    const adminPlRes = await fetch(`${httpBase}/admin/record-portal-links`, { headers: adminHdr });
    assert.equal(adminPlRes.status, 200);
    const adminPl = (await adminPlRes.json()) as {
      links: Array<{ id: string; workspace: string; status: string; tokenHash?: unknown }>;
    };
    assert.equal(adminPl.links.length, 2);
    assert.equal(adminPl.links.find((l) => l.id === createdPortal.link!.id)?.status, "active");
    assert.equal(adminPl.links.find((l) => l.id === expPortal.link!.id)?.status, "revoked");
    assert.equal(adminPl.links[0]!.tokenHash, undefined);

    const adminRevRes = await fetch(
      `${httpBase}/admin/record-portal-links/${ws}/${createdPortal.link.id}/revoke`,
      { method: "POST", headers: adminHdr },
    );
    assert.equal(adminRevRes.status, 200);
    const afterAdminRev = await fetch(`${httpBase}/record/portal/${createdPortal.token}`);
    assert.equal(afterAdminRev.status, 410);
    assert.equal(((await afterAdminRev.json()) as { reason: string }).reason, "revoked");

    // 9. Toggling record off returns 503 without restart
    const offRes = await fetch(`${httpBase}/admin/services`, {
      method: "PUT",
      headers: adminHdr,
      body: JSON.stringify({ service: "record", enabled: false }),
    });
    assert.equal(offRes.status, 200);
    const disabledSync = await fetch(`${httpBase}/record/workspaces/${ws}/events/sync`, {
      method: "POST",
      headers: { "x-host-code": "rec-host-secret", "content-type": "application/json" },
      body: JSON.stringify({ workspace: ws, events: [] }),
    });
    assert.equal(disabledSync.status, 503);
    assert.deepEqual(await disabledSync.json(), { error: "service disabled", service: "record" });
    const disabledBlob = await fetch(`${httpBase}/record/workspaces/${ws}/blobs/${stored.id}`, {
      headers: { "x-host-code": "rec-host-secret" },
    });
    assert.equal(disabledBlob.status, 503);
  } finally {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Record blob endpoint returns 302 redirect when backed by presignGet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-rec-presign-"));
  const { MemoryBlobStore } = await import("@amalgative/storage");
  const innerBlobs = new MemoryBlobStore();
  const memBlobs: import("@amalgative/storage").BlobStore = {
    put: (k, b, o) => innerBlobs.put(k, b, o),
    get: (k) => innerBlobs.get(k),
    head: (k) => innerBlobs.head(k),
    delete: (k) => innerBlobs.delete(k),
    presignGet: async (key) => `https://r2.example.invalid/${encodeURIComponent(key)}?sig=ok`,
  };

  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: dir,
      AMED_ADMIN_TOKEN: "rec-presign-admin",
      AMED_DEV: "1",
    }),
    { recordBlobStore: memBlobs },
  );
  const httpBase = server.url.replace(/^ws/, "http");
  try {
    const put = await fetch(`${httpBase}/record/workspaces/ws-s3/blobs/blob01`, {
      method: "PUT",
      headers: { "content-type": "image/png", "x-record-hint": "site-photo.png" },
      body: new Uint8Array([137, 80, 78, 71]),
    });
    assert.equal(put.status, 201);

    const get = await fetch(`${httpBase}/record/workspaces/ws-s3/blobs/blob01`, { redirect: "manual" });
    assert.equal(get.status, 302);
    assert.match(get.headers.get("location") ?? "", /^https:\/\/r2\.example\.invalid\/record%2Fws-s3%2Fblob01\?sig=ok$/);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
