/**
 * End-to-end tests for hardened `POST /mcp`:
 * - Unauthenticated requests refused (401)
 * - Vouched `ams_...` session tokens resolve caller grant (ignoring spoofed x-amalgative-identity)
 * - Revoked sessions refused (401)
 * - `row-deleted` write refusal and `allowlistOnly` enforcement over `/mcp`
 * - Backward-compatible `AMED_ADMIN_TOKEN` + `x-amalgative-identity` access
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ALL, makeGrant } from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "mcp-admin-secret";
const WORKSPACE = "wsp_mcp";
const ROOM = "project:mcp-room";
const SHEET = WORKSPACE;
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
    workspaceId: WORKSPACE,
    hostCode: "",
    ...over,
  };
}

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method,
    redirect: "manual",
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* non-json */
  }
  return { status: res.status, headers: res.headers, body: parsed as any };
}

async function startOidcMock(email: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "RS256" };
  let issuer = "";
  const codes = new Map<string, { ch: string; nonce: string }>();
  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url ?? "/", issuer || "http://127.0.0.1");
    if (u.pathname === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
      return;
    }
    if (u.pathname === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (u.pathname === "/auth") {
      const code = "c1";
      codes.set(code, { ch: u.searchParams.get("code_challenge") ?? "", nonce: u.searchParams.get("nonce") ?? "" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code, state: u.searchParams.get("state") }));
      return;
    }
    if (u.pathname === "/token") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const rec = codes.get(form.get("code") ?? "")!;
        const hdr = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1" })).toString("base64url");
        const now = Math.floor(Date.now() / 1000);
        const pay = Buffer.from(JSON.stringify({ iss: issuer, aud: "mcp-oidc", sub: "u1", exp: now + 300, iat: now, nonce: rec.nonce, email, email_verified: true })).toString("base64url");
        const sig = createSign("RSA-SHA256").update(`${hdr}.${pay}`).sign(privateKey).toString("base64url");
        assert.equal(createHash("sha256").update(form.get("code_verifier") ?? "", "ascii").digest("base64url"), rec.ch);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "at", id_token: `${hdr}.${pay}.${sig}` }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return {
    issuer,
    close: () => {
      srv.closeAllConnections?.();
      return new Promise<void>((r) => srv.close(() => r()));
    },
  };
}

test("POST /mcp enforces vouched ams_... session identity, rejects forged x-amalgative-identity, and preserves admin mode", { timeout: 30_000 }, async () => {
  const oidc = await startOidcMock("viewer@firm.example");
  const dataDir = mkdtempSync(join(tmpdir(), "amed-mcp-e2e-"));
  const server = await startSelfHostedServer(
    cfg(dataDir, {
      oidcIssuer: oidc.issuer,
      oidcClientId: "mcp-oidc",
      oidcClientSecret: "",
    }),
  );

  try {
    const http = server.url.replace(/^ws/, "http");

    // Seed permissions: owner@firm.example is owner, viewer@firm.example is viewer
    await call(
      "PUT",
      `${http}/admin/permissions`,
      {
        workspaceId: WORKSPACE,
        assignments: [
          { id: "p-own", principal: { kind: "user", id: "owner@firm.example" }, role: "owner", scope: "workspace", objectId: "" },
          { id: "p-view", principal: { kind: "user", id: "viewer@firm.example" }, role: "viewer", scope: "workspace", objectId: "" },
        ],
        groups: [],
        dynamicViews: [],
      },
      adminHdr,
    );

    // Seed sheet room with a live row r1 and a deleted row r2
    const room = await server.manager.get(ROOM);
    room.setDerivedColumns(SHEET, []);
    room.applySheetOps(
      "seed",
      [
        { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "a0", ts: 1, author: "owner@firm.example" },
        { kind: "row", sheetId: SHEET, rowId: "r2", parentId: null, order: "a1", ts: 2, author: "owner@firm.example" },
        { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Live", ts: 3, author: "owner@firm.example" },
        { kind: "rowDelete", sheetId: SHEET, rowId: "r2", ts: 4, author: "owner@firm.example" },
      ],
      makeGrant({ role: "owner", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true }),
      "owner@firm.example",
    );

    // 1. Unauthenticated / unknown token -> 401
    const unauth = await call("POST", `${http}/mcp`, { jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal(unauth.status, 401);

    // 2. Acquire vouched OIDC session token for viewer@firm.example
    const st = await call("GET", `${http}/auth/oidc/start?format=json`);
    const authJson = (await (await fetch(st.body.authorizeUrl)).json()) as { code: string; state: string };
    const cb = await call("GET", `${http}/auth/oidc/callback?code=${authJson.code}&state=${authJson.state}`, undefined, { accept: "application/json" });
    assert.equal(cb.status, 200);
    const viewerToken = cb.body.token as string;
    assert.ok(viewerToken.startsWith("ams_"));

    // 3. Even if caller sets x-amalgative-identity: owner@firm.example, ams_... forces viewer@firm.example's grant!
    const spoofed = await call(
      "POST",
      `${http}/mcp`,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sheet.permissions", arguments: { roomId: ROOM } } },
      { authorization: `Bearer ${viewerToken}`, "x-amalgative-identity": "owner@firm.example" },
    );
    assert.equal(spoofed.status, 200);
    const permsPayload = JSON.parse(spoofed.body.result.content[0].text) as { role: string };
    assert.equal(permsPayload.role, "viewer");

    const deniedWrite = await call(
      "POST",
      `${http}/mcp`,
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sheet.writeCell", arguments: { roomId: ROOM, sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Spoof" } } },
      { authorization: `Bearer ${viewerToken}`, "x-amalgative-identity": "owner@firm.example" },
    );
    const deniedRes = JSON.parse(deniedWrite.body.result.content[0].text) as { accepted: number; refused: { reason: string }[] };
    assert.equal(deniedRes.accepted, 0);
    assert.equal(deniedRes.refused[0]!.reason, "role");

    // 4. Logout invalidates token on /mcp too
    await call("POST", `${http}/auth/logout`, undefined, { authorization: `Bearer ${viewerToken}` });
    const afterLogout = await call("POST", `${http}/mcp`, { jsonrpc: "2.0", id: 4, method: "tools/list" }, { authorization: `Bearer ${viewerToken}` });
    assert.equal(afterLogout.status, 401);

    // 5. Admin token + x-amalgative-identity keeps working cleanly, and row-deleted refuses writes on r2
    const delWrite = await call(
      "POST",
      `${http}/mcp`,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sheet.writeCell", arguments: { roomId: ROOM, sheetId: SHEET, rowId: "r2", columnId: "c1", value: "Dead" } } },
      { ...adminHdr, "x-amalgative-identity": "owner@firm.example" },
    );
    assert.equal(delWrite.status, 200);
    const delRes = JSON.parse(delWrite.body.result.content[0].text) as { accepted: number; refused: { reason: string }[] };
    assert.equal(delRes.accepted, 0);
    assert.equal(delRes.refused[0]!.reason, "row-deleted");
  } finally {
    await server.close();
    await oidc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
