/**
 * End-to-end tests for Opt-in Self-Hosted Identity (Milestone 4):
 * - Email 6-digit OTP & magic-link sign-in via SMTP
 * - Per-email cooldown, 5-attempt lockout, single-use magic links, domain + allowlist gates
 * - OIDC / SSO (PKCE S256 + RS256 JWKS verification against an in-process loopback mock IdP)
 * - Cryptographically vouched WebSocket identity overriding forged `hello.identity`
 *   (Sequence `not-sharer` + Draft branch attribution)
 * - `AMED_AUTH_MODE=required` gating general rooms while preserving scoped room tickets
 * - Session persistence across server restart and `/admin/auth/sessions*` revocation
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  type ServerMsg,
} from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "auth-e2e-admin";
const WORKSPACE = "wsp_auth";
const authHeader = { authorization: `Bearer ${ADMIN}` };
const openSockets = new Set<WebSocket>();

function baseConfig(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "lan-code",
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

async function call(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: any; text: string }> {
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
    /* non-JSON */
  }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

function connectWs(wsUrl: string, hello: Record<string, unknown>) {
  const frames: ServerMsg[] = [];
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(JSON.stringify(hello));
      resolve();
    });
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  const waitFor = async (pred: (m: ServerMsg) => boolean, startAt = 0, ms = 3000): Promise<ServerMsg> => {
    const until = Date.now() + ms;
    for (;;) {
      const hit = frames.slice(startAt).find(pred);
      if (hit) return hit;
      if (Date.now() > until) throw new Error(`timeout waiting for WS frame; saw ${JSON.stringify(frames.slice(startAt))}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return {
    frames,
    opened,
    closed,
    waitFor,
    send: (msg: unknown) => ws.send(JSON.stringify(msg)),
    close: () => ws.close(),
  };
}

function decodeQuotedPrintable(raw: string): string {
  return raw
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

async function startFakeSmtp() {
  const messages: Array<{ from: string; to: string[]; data: string }> = [];
  const sockets = new Set<import("node:net").Socket>();
  const srv = createNetServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let inData = false;
    let buf = "";
    let cur = { from: "", to: [] as string[], data: "" };
    sock.write("220 mock-smtp ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            messages.push(cur);
            cur = { from: "", to: [], data: "" };
            sock.write("250 2.0.0 queued\r\n");
          } else {
            cur.data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO")) sock.write("250-mock-smtp\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 mock-smtp\r\n");
        else if (up.startsWith("MAIL FROM:")) {
          cur.from = line.slice(10).trim();
          sock.write("250 OK\r\n");
        } else if (up.startsWith("RCPT TO:")) {
          cur.to.push(line.slice(8).trim());
          sock.write("250 OK\r\n");
        } else if (up === "DATA") {
          inData = true;
          sock.write("354 go ahead\r\n");
        } else if (up === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else if (up === "RSET" || up === "NOOP") {
          sock.write("250 OK\r\n");
        } else {
          sock.write("502 unsupported\r\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  return {
    smtpUrl: `smtp://127.0.0.1:${port}`,
    messages,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

interface MockOidcOpts {
  clientId: string;
  clientSecret: string;
}

async function startMockOidcProvider(opts: MockOidcOpts) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "RS256" };
  let nextClaims: Record<string, unknown> = { email: "carol@firm.example", email_verified: true, name: "Carol Eng" };
  let tamperSig = false;
  let lastAuthorizeQuery: URLSearchParams | null = null;
  let lastTokenBody: URLSearchParams | null = null;
  const authCodes = new Map<string, { codeChallenge: string; nonce: string; claims: Record<string, unknown> }>();
  let issuer = "";

  const signJwt = (payload: Record<string, unknown>) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
    const pay = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const input = `${hdr}.${pay}`;
    const s = createSign("RSA-SHA256").update(input).sign(privateKey);
    if (tamperSig) s[0] = (s[0]! ^ 0xff) & 0xff;
    return `${input}.${s.toString("base64url")}`;
  };

  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url ?? "/", issuer || "http://127.0.0.1");
    if (req.method === "GET" && u.pathname === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }),
      );
      return;
    }
    if (req.method === "GET" && u.pathname === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/authorize") {
      lastAuthorizeQuery = u.searchParams;
      const code = `code-${Math.random().toString(36).slice(2, 10)}`;
      authCodes.set(code, {
        codeChallenge: u.searchParams.get("code_challenge") ?? "",
        nonce: u.searchParams.get("nonce") ?? "",
        claims: { ...nextClaims },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code, state: u.searchParams.get("state") }));
      return;
    }
    if (req.method === "POST" && u.pathname === "/token") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        lastTokenBody = form;
        const code = form.get("code") ?? "";
        const rec = authCodes.get(code);
        authCodes.delete(code);
        if (!rec || form.get("client_id") !== opts.clientId || form.get("client_secret") !== opts.clientSecret) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant", detail: form.get("client_secret") ?? "" }));
          return;
        }
        const verifier = form.get("code_verifier") ?? "";
        const checkChallenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
        if (checkChallenge !== rec.codeChallenge) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_pkce" }));
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = signJwt({
          iss: issuer,
          aud: opts.clientId,
          sub: "sub-carol",
          exp: nowSec + 300,
          iat: nowSec,
          nonce: rec.nonce,
          ...rec.claims,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "at", token_type: "Bearer", id_token: idToken }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  issuer = `http://127.0.0.1:${port}`;
  return {
    issuer,
    setNextClaims: (c: Record<string, unknown>) => {
      nextClaims = c;
    },
    setTamperSig: (v: boolean) => {
      tamperSig = v;
    },
    getLastAuthorizeQuery: () => lastAuthorizeQuery,
    getLastTokenBody: () => lastTokenBody,
    issueFakeCodeForQuery: (q: URLSearchParams) => {
      const code = `manual-${Math.random().toString(36).slice(2, 10)}`;
      authCodes.set(code, {
        codeChallenge: q.get("code_challenge") ?? "",
        nonce: "wrong-nonce",
        claims: { ...nextClaims },
      });
      return code;
    },
    close: () => {
      srv.closeAllConnections?.();
      return new Promise<void>((resolve) => srv.close(() => resolve()));
    },
  };
}

test("Email OTP + vouched WebSocket identity + Sequence not-sharer + Draft branch attribution + logout", { timeout: 30_000 }, async () => {
  const smtp = await startFakeSmtp();
  const dataDir = mkdtempSync(join(tmpdir(), "amed-auth-email-"));
  const server = await startSelfHostedServer(
    baseConfig(dataDir, {
      authMode: "optional",
      authEmail: true,
      authAllowedDomains: ["firm.example"],
      smtpUrl: smtp.smtpUrl,
      mailFrom: '"Amalgative Auth" <auth@firm.example>',
      publicUrl: "http://auth.probe.example:8788",
    }),
  );

  try {
    const http = server.url.replace(/^ws/, "http");
    const info = (await call("GET", `${http}/info`)).body;
    assert.equal(info.auth.mode, "optional");
    assert.equal(info.auth.emailEnabled, true);
    assert.deepEqual(info.auth.allowedDomains, ["firm.example"]);

    // Setup permissions so alice and bob are workspace editors
    await call(
      "PUT",
      `${http}/admin/permissions`,
      {
        workspaceId: WORKSPACE,
        assignments: [
          { id: "a", principal: { kind: "user", id: "alice@firm.example" }, role: "editor", scope: "workspace", objectId: "" },
          { id: "b", principal: { kind: "user", id: "bob@firm.example" }, role: "editor", scope: "workspace", objectId: "" },
        ],
        groups: [],
        dynamicViews: [],
      },
      authHeader,
    );

    // Outside allowedDomains is refused
    const deniedDomain = await call("POST", `${http}/auth/email/start`, { email: "outsider@other.example" });
    assert.equal(deniedDomain.status, 403);
    assert.equal(smtp.messages.length, 0);

    // Start email challenge for Alice
    const start1 = await call("POST", `${http}/auth/email/start`, { email: "Alice@Firm.Example" });
    assert.equal(start1.status, 200);
    assert.equal(start1.body.ok, true);
    assert.equal(smtp.messages.length, 1);

    // Cooldown rate-limit refuses immediate resend
    const resend = await call("POST", `${http}/auth/email/start`, { email: "alice@firm.example" });
    assert.equal(resend.status, 429);

    const mailText = smtp.messages[0]!.data.replace(/=\r?\n/g, "");
    const codeMatch = /Your Amalgative sign-in code is:\s*(\d{6})/.exec(mailText);
    assert.ok(codeMatch, `6-digit code present in email:\n${mailText}`);
    const otp = codeMatch[1]!;

    // Wrong code decrements attempts; valid code succeeds
    const badAttempt = await call("POST", `${http}/auth/email/verify`, {
      challengeId: start1.body.challengeId,
      email: "alice@firm.example",
      code: otp === "000000" ? "999999" : "000000",
    });
    assert.equal(badAttempt.status, 401);

    const okVerify = await call("POST", `${http}/auth/email/verify`, {
      challengeId: start1.body.challengeId,
      email: "alice@firm.example",
      code: otp,
    });
    assert.equal(okVerify.status, 200);
    const aliceToken = okVerify.body.token as string;
    assert.ok(aliceToken.startsWith("ams_"));
    assert.equal(okVerify.body.session.identity, "alice@firm.example");

    // Reusing consumed OTP fails
    const reuse = await call("POST", `${http}/auth/email/verify`, {
      challengeId: start1.body.challengeId,
      email: "alice@firm.example",
      code: otp,
    });
    assert.equal(reuse.status, 401);

    // Session introspection works
    const me = await call("GET", `${http}/auth/session`, undefined, { authorization: `Bearer ${aliceToken}` });
    assert.equal(me.status, 200);
    assert.equal(me.body.session.identity, "alice@firm.example");

    // Vouched WS identity overrides forged `hello.identity` for both Sequence `not-sharer` and Draft branch author
    const aliceSheet = connectWs(server.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room: "project:seq-auth",
      clientId: "alice-ws",
      token: aliceToken,
      identity: "bob@firm.example", // FORGED! Must be ignored because token vouches alice@firm.example
      presence: { name: "Alice", color: "#08f" },
    });
    await aliceSheet.opened;
    await aliceSheet.waitFor((m) => m.t === "welcome");

    // Bob connects via legacy join code + self-declared identity and shares a scenario as bob@firm.example
    const bobSheet = connectWs(server.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "sequence",
      productSchemaVersion: SHEET_SCHEMA_VERSION,
      room: "project:seq-auth",
      clientId: "bob-ws",
      token: "lan-code",
      identity: "bob@firm.example",
      presence: { name: "Bob", color: "#f80" },
    });
    await bobSheet.opened;
    await bobSheet.waitFor((m) => m.t === "welcome");

    bobSheet.send({
      t: "sheetOp",
      ops: [
        {
          kind: "scenario",
          sheetId: WORKSPACE,
          scenarioId: "sc-1",
          part: 0,
          value: {
            v: 1,
            name: "Bob Plan",
            note: "",
            createdAt: "2026-10-20",
            createdBy: "bob@firm.example",
            sharedBy: "bob@firm.example",
            sharedByName: "Bob",
            sharedAt: 1,
            columns: [],
            schedule: {},
            recurrences: {},
            parts: [],
          },
          ts: 100,
          author: "bob@firm.example",
        },
      ],
    });
    await aliceSheet.waitFor((m) => m.t === "sheetOp");

    // Alice (forging hello.identity="bob@firm.example") tries to unshare Bob's scenario -> refused `not-sharer`!
    const aliceStart = aliceSheet.frames.length;
    aliceSheet.send({
      t: "sheetOp",
      ops: [
        {
          kind: "scenario",
          sheetId: WORKSPACE,
          scenarioId: "sc-1",
          part: 0,
          value: null,
          ts: 200,
          author: "bob@firm.example",
        },
      ],
    });
    const refused = (await aliceSheet.waitFor(
      (m) => m.t === "sheetRefused",
      aliceStart,
    )) as { refused?: Array<{ reason: string }> };
    assert.equal(refused.refused?.[0]?.reason, "not-sharer");

    // Draft branch attribution uses vouched identity alice@firm.example, ignoring forged hello.identity
    const draftWs = connectWs(server.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      room: "doc:draft-vouch/sheet-1",
      clientId: "alice-draft",
      token: aliceToken,
      identity: "bob@firm.example", // FORGED!
      presence: { name: "Alice", color: "#0a0" },
    });
    await draftWs.opened;
    await draftWs.waitFor((m) => m.t === "welcome");
    draftWs.send({ t: "draftBranch", name: "option-a", from: "main", forkSeq: 0 });
    const branchesFrame = (await draftWs.waitFor((m) => m.t === "draftBranches")) as {
      branches: Array<{ name: string; author?: string }>;
    };
    const createdBranch = branchesFrame.branches.find((b) => b.name === "option-a");
    assert.equal(createdBranch?.author, "alice@firm.example");

    // Logout revokes token immediately; reconnect fails
    const out = await call("POST", `${http}/auth/logout`, undefined, { authorization: `Bearer ${aliceToken}` });
    assert.equal(out.status, 200);
    const badWs = connectWs(server.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: "project:seq-auth",
      clientId: "alice-2",
      token: aliceToken,
      presence: { name: "Alice", color: "#08f" },
    });
    await badWs.opened;
    const errFrame = (await badWs.waitFor((m) => m.t === "error")) as { code: string };
    assert.equal(errFrame.code, "unauthorized");
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    await smtp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Email magic-link single-use + allowlistOnly + lockout after 5 bad OTP guesses", { timeout: 30_000 }, async () => {
  const smtp = await startFakeSmtp();
  const dataDir = mkdtempSync(join(tmpdir(), "amed-auth-magic-"));
  const server = await startSelfHostedServer(
    baseConfig(dataDir, {
      authEmail: true,
      allowlistOnly: true,
      smtpUrl: smtp.smtpUrl,
      mailFrom: '"Amalgative Auth" <auth@firm.example>',
      publicUrl: "http://review.probe.example:8788",
    }),
  );

  try {
    const http = server.url.replace(/^ws/, "http");

    // Not on allowlist -> refused before sending mail
    const blocked = await call("POST", `${http}/auth/email/start`, { email: "nobody@firm.example" });
    assert.equal(blocked.status, 403);
    assert.equal(smtp.messages.length, 0);

    // Add to allowlist, start sign-in
    await call("POST", `${http}/admin/members`, { id: "dave@firm.example", role: "editor" }, authHeader);
    const start = await call("POST", `${http}/auth/email/start`, { email: "dave@firm.example" });
    assert.equal(start.status, 200);
    assert.equal(smtp.messages.length, 1);

    const raw = decodeQuotedPrintable(smtp.messages[0]!.data);
    const linkMatch = /https?:\/\/[^\s]+\/auth\/email\/magic\?token=([A-Za-z0-9_-]+)/.exec(raw);
    assert.ok(linkMatch, `magic link present in email:\n${raw}`);
    const magicToken = linkMatch[1]!;

    // Consume magic link once -> succeeds and issues session token
    const m1 = await call("GET", `${http}/auth/email/magic?token=${encodeURIComponent(magicToken)}`, undefined, { accept: "application/json" });
    assert.equal(m1.status, 200);
    assert.ok(String(m1.body.token).startsWith("ams_"));

    // Second use fails
    const m2 = await call("GET", `${http}/auth/email/magic?token=${encodeURIComponent(magicToken)}`, undefined, { accept: "application/json" });
    assert.equal(m2.status, 401);

    // Lockout after 5 wrong OTP guesses on another allowlisted user
    await call("POST", `${http}/admin/members`, { id: "eve@firm.example", role: "viewer" }, authHeader);
    const s2 = await call("POST", `${http}/auth/email/start`, { email: "eve@firm.example" });
    const raw2 = decodeQuotedPrintable(smtp.messages[1]!.data);
    const code2 = /Your Amalgative sign-in code is:\s*(\d{6})/.exec(raw2)![1]!;
    const wrongCode = code2 === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      const r = await call("POST", `${http}/auth/email/verify`, { challengeId: s2.body.challengeId, email: "eve@firm.example", code: wrongCode });
      assert.equal(r.status, 401);
    }
    const locked = await call("POST", `${http}/auth/email/verify`, { challengeId: s2.body.challengeId, email: "eve@firm.example", code: code2 });
    assert.equal(locked.status, 401);
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    await smtp.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("OIDC PKCE + RS256 JWKS, redirect origin guard, AMED_AUTH_MODE=required, restart persistence, and admin revocation", { timeout: 30_000 }, async () => {
  const oidcSecret = "test-oidc-client-secret-value";
  const oidc = await startMockOidcProvider({ clientId: "amed-client", clientSecret: oidcSecret });
  const dataDir = mkdtempSync(join(tmpdir(), "amed-auth-oidc-"));

  const cfg1 = baseConfig(dataDir, {
    authMode: "required",
    oidcIssuer: oidc.issuer,
    oidcClientId: "amed-client",
    oidcClientSecret: oidcSecret,
    oidcAllowedRedirectOrigins: ["http://127.0.0.1:4173"],
  });
  const s1 = await startSelfHostedServer(cfg1);

  let carolToken = "";
  let carolSessionId = "";

  try {
    const http = s1.url.replace(/^ws/, "http");

    // Unapproved redirect origin is refused before redirecting
    const badRedir = await call("GET", `${http}/auth/oidc/start?redirect=${encodeURIComponent("https://evil.example/steal")}&format=json`);
    assert.equal(badRedir.status, 400);

    // Valid OIDC start with approved redirect
    const start = await call("GET", `${http}/auth/oidc/start?redirect=${encodeURIComponent("http://127.0.0.1:4173/done")}&format=json`);
    assert.equal(start.status, 200);
    assert.ok(String(start.body.authorizeUrl).includes("code_challenge_method=S256"));

    // Drive mock IdP /authorize
    const authRes = await fetch(start.body.authorizeUrl as string);
    assert.equal(authRes.status, 200);
    const { code, state } = (await authRes.json()) as { code: string; state: string };

    // Unknown state fails
    const badState = await call("GET", `${http}/auth/oidc/callback?code=${encodeURIComponent(code)}&state=bogus`, undefined, { accept: "application/json" });
    assert.equal(badState.status, 400);

    // Complete callback -> 302 redirect with #token=... fragment
    const cb = await call("GET", `${http}/auth/oidc/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
    assert.equal(cb.status, 302);
    const loc = cb.headers.get("location") ?? "";
    assert.ok(loc.startsWith("http://127.0.0.1:4173/done#token="), `unexpected redirect: ${loc}`);
    carolToken = decodeURIComponent(loc.split("#token=")[1]!);
    assert.ok(carolToken.startsWith("ams_"));

    // Tampered JWT signature is rejected cleanly
    oidc.setTamperSig(true);
    const startTamper = await call("GET", `${http}/auth/oidc/start?format=json`);
    const authTamper = (await (await fetch(startTamper.body.authorizeUrl as string)).json()) as { code: string; state: string };
    const cbTamper = await call("GET", `${http}/auth/oidc/callback?code=${encodeURIComponent(authTamper.code)}&state=${encodeURIComponent(authTamper.state)}`, undefined, { accept: "application/json" });
    assert.equal(cbTamper.status, 401);
    oidc.setTamperSig(false);

    // email_verified: false is rejected cleanly
    oidc.setNextClaims({ email: "carol@firm.example", email_verified: false, name: "Carol" });
    const startUnv = await call("GET", `${http}/auth/oidc/start?format=json`);
    const authUnv = (await (await fetch(startUnv.body.authorizeUrl as string)).json()) as { code: string; state: string };
    const cbUnv = await call("GET", `${http}/auth/oidc/callback?code=${encodeURIComponent(authUnv.code)}&state=${encodeURIComponent(authUnv.state)}`, undefined, { accept: "application/json" });
    assert.equal(cbUnv.status, 401);
    oidc.setNextClaims({ email: "carol@firm.example", email_verified: true, name: "Carol Eng" });

    // Wrong nonce is rejected cleanly
    const startNonce = await call("GET", `${http}/auth/oidc/start?format=json`);
    const qNonce = oidc.getLastAuthorizeQuery()!;
    const manualCode = oidc.issueFakeCodeForQuery(qNonce);
    const cbNonce = await call("GET", `${http}/auth/oidc/callback?code=${encodeURIComponent(manualCode)}&state=${encodeURIComponent(startNonce.body.state)}`, undefined, { accept: "application/json" });
    assert.equal(cbNonce.status, 401);

    // AMED_AUTH_MODE=required rejects legacy join-code on general rooms
    const rejectedLegacy = connectWs(s1.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: "project:general",
      clientId: "legacy-1",
      token: "lan-code",
      presence: { name: "Legacy", color: "#555" },
    });
    await rejectedLegacy.opened;
    assert.equal(((await rejectedLegacy.waitFor((m) => m.t === "error")) as { code: string }).code, "unauthorized");

    // Valid OIDC session admits user
    const wsCarol = connectWs(s1.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: "project:general",
      clientId: "carol-1",
      token: carolToken,
      presence: { name: "Carol", color: "#08f" },
    });
    await wsCarol.opened;
    await wsCarol.waitFor((m) => m.t === "welcome");

    // Scoped Huddle room ticket still works in AMED_AUTH_MODE=required
    const hud = await call("POST", `${http}/huddles`, { title: "Review", identity: "ann@firm.example", mode: "open", openRole: "markup" }, authHeader);
    assert.equal(hud.status, 201);
    const joinHud = await call("POST", `${http}/huddles/join`, { code: hud.body.code, identity: "guest@partner.example" });
    assert.equal(joinHud.status, 200);
    const wsHud = connectWs(s1.url, {
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: `project:${hud.body.huddleId}`,
      clientId: "guest-1",
      token: joinHud.body.ticket,
      presence: { name: "Guest", color: "#888" },
    });
    await wsHud.opened;
    await wsHud.waitFor((m) => m.t === "welcome");

    // Admin list sessions omits tokenHash and oidcClientSecret
    const listed = await call("GET", `${http}/admin/auth/sessions`, undefined, authHeader);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.sessions.length, 1);
    carolSessionId = listed.body.sessions[0].id;
    assert.equal(listed.body.sessions[0].provider, "oidc");
    assert.equal(listed.text.includes("tokenHash"), false);
    assert.equal(listed.text.includes(oidcSecret), false);
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s1.close();
  }

  // Restart server — SQLite auth_sessions survives restart, then admin revocation invalidates it
  const s2 = await startSelfHostedServer(cfg1);
  try {
    const http2 = s2.url.replace(/^ws/, "http");
    const sess = await call("GET", `${http2}/auth/session`, undefined, { authorization: `Bearer ${carolToken}` });
    assert.equal(sess.status, 200);
    assert.equal(sess.body.session.identity, "carol@firm.example");

    const rev = await call("POST", `${http2}/admin/auth/sessions/revoke`, { id: carolSessionId }, authHeader);
    assert.equal(rev.status, 200);

    const afterRev = await call("GET", `${http2}/auth/session`, undefined, { authorization: `Bearer ${carolToken}` });
    assert.equal(afterRev.status, 401);
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await s2.close();
    await oidc.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
