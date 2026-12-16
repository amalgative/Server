/**
 * Tests for the Apache-2.0 extension interfaces wired through @amalgative/protocol,
 * @amalgative/storage, @amalgative/ws-host, and apps/self-hosted:
 * 1. `ClaimsRoleMapper` on OIDC sign-in (allow + role sync, deny with 403)
 * 2. `onRoomEvent` streaming `chat.message`, `comment.ops`, `draft.push`, `draft.branch`
 *    while isolating throwing listeners
 * 3. `onServerEvent` receiving audit events even with zero HTTP webhooks configured
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import {
  DRAFT_TRUNK,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  type ClaimsRoleMapper,
  type ClientMsg,
  type ServerMsg,
} from "@amalgative/protocol";
import { LinkRateLimiter, SqliteStore } from "@amalgative/storage";
import type { RoomDomainEvent } from "@amalgative/ws-host";
import { createAuthService } from "../src/auth.ts";
import { createMailer, parseMailSettings } from "../src/mail.ts";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";
import type { ServerDomainEvent } from "../src/webhooks.ts";

function baseConfig(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: "ext-admin",
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_ext",
    hostCode: "ext-host",
    ...over,
  };
}

class WsClient {
  readonly ws: WebSocket;
  private queue: ServerMsg[] = [];
  private waiters: ((m: ServerMsg) => void)[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMsg;
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    });
  }

  async open(): Promise<void> {
    if (this.ws.readyState === this.ws.OPEN) return;
    await new Promise<void>((res, rej) => {
      this.ws.once("open", () => res());
      this.ws.once("error", rej);
    });
  }

  send(msg: ClientMsg): void {
    this.ws.send(JSON.stringify(msg));
  }

  async nextOf<T extends ServerMsg["t"]>(t: T, timeoutMs = 2000): Promise<Extract<ServerMsg, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await new Promise<ServerMsg>((resolve, reject) => {
        const queued = this.queue.shift();
        if (queued) return resolve(queued);
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${t}`)), Math.max(1, deadline - Date.now()));
        this.waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
      if (m.t === t) return m as Extract<ServerMsg, { t: T }>;
    }
  }

  close(): void {
    this.ws.close();
  }
}

test("ClaimsRoleMapper intercepts OIDC login to sync roles and deny unauthorized groups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-ext-oidc-"));
  const store = new SqliteStore(join(dir, "rooms.db"));
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k1", use: "sig", alg: "RS256" };
  const issuer = "https://idp.example.com";
  const clientId = "amalgative-app";

  let nextClaims: Record<string, unknown> = {
    sub: "u-1",
    email: "alice@firm.example",
    email_verified: true,
    name: "Alice",
    groups: ["cad-editors"],
  };

  const signJwt = (payload: Record<string, unknown>) => {
    const hdr = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "k1" })).toString("base64url");
    const pay = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = createSign("RSA-SHA256").update(`${hdr}.${pay}`).sign(privateKey).toString("base64url");
    return `${hdr}.${pay}.${sig}`;
  };

  let capturedNonce = "";
  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    if (u === `${issuer}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        }),
        { status: 200 },
      );
    }
    if (u === `${issuer}/jwks`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    if (u === `${issuer}/token`) {
      const nowSec = Math.floor(Date.now() / 1000);
      const id_token = signJwt({
        iss: issuer,
        aud: clientId,
        exp: nowSec + 300,
        iat: nowSec,
        nonce: capturedNonce,
        ...nextClaims,
      });
      return new Response(JSON.stringify({ id_token }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const mapperCalls: { email: string; groups?: string[]; issuer: string }[] = [];
  const claimsMapper: ClaimsRoleMapper = (claims, ctx) => {
    mapperCalls.push({ email: claims.email, groups: claims.groups, issuer: ctx.issuer });
    if (claims.groups?.includes("cad-editors")) {
      return { allow: true, role: "editor", groups: claims.groups };
    }
    return { allow: false, reason: "missing required group" };
  };

  try {
    const mailSettings = parseMailSettings({});
    assert.equal(mailSettings.ok, true);
    const auth = createAuthService({
      config: baseConfig(dir, {
        authMode: "optional",
        oidcIssuer: issuer,
        oidcClientId: clientId,
        oidcClientSecret: "sec",
      }),
      store,
      secret: "test-secret",
      mailer: createMailer(mailSettings.config),
      publicUrl: null,
      runtime: { port: 8788, useTls: false },
      limiter: new LinkRateLimiter(),
      fetchFn: mockFetch,
      claimsMapper,
    });

    const start1 = await auth.startOidc({ format: "json" });
    assert.equal(start1.status, 200);
    const authUrl1 = new URL((start1.body as { authorizeUrl: string }).authorizeUrl);
    capturedNonce = authUrl1.searchParams.get("nonce") ?? "";
    const cb1 = await auth.callbackOidc({
      code: "code-1",
      state: authUrl1.searchParams.get("state"),
      acceptHtml: false,
    });
    assert.equal(cb1.status, 200);
    assert.equal(store.getMember("alice@firm.example")?.role, "editor");
    assert.equal(mapperCalls[0]?.issuer, issuer);
    assert.deepEqual(mapperCalls[0]?.groups, ["cad-editors"]);

    nextClaims = {
      sub: "u-2",
      email: "bob@firm.example",
      email_verified: true,
      name: "Bob",
      groups: ["guests"],
    };
    const start2 = await auth.startOidc({ format: "json" });
    const authUrl2 = new URL((start2.body as { authorizeUrl: string }).authorizeUrl);
    capturedNonce = authUrl2.searchParams.get("nonce") ?? "";
    const cb2 = await auth.callbackOidc({
      code: "code-2",
      state: authUrl2.searchParams.get("state"),
      acceptHtml: false,
    });
    assert.equal(cb2.status, 403);
    assert.deepEqual(cb2.body, { error: "missing required group" });
    assert.equal(store.getMember("bob@firm.example"), null);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startSelfHostedServer emits RoomDomainEvent and ServerDomainEvent safely", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-ext-events-"));
  const roomEvents: RoomDomainEvent[] = [];
  const serverEvents: ServerDomainEvent[] = [];

  const server = await startSelfHostedServer(baseConfig(dir), {
    onRoomEvent(ev) {
      roomEvents.push(ev);
      if (ev.kind === "chat.message") {
        throw new Error("simulated listener failure");
      }
    },
    onServerEvent(ev) {
      serverEvents.push(ev);
    },
  });

  const ws = new WsClient(server.url);
  const wsPeer = new WsClient(server.url);
  try {
    const httpUrl = server.url.replace(/^ws/, "http");
    const permRes = await fetch(`${httpUrl}/admin/permissions`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer ext-admin" },
      body: JSON.stringify({
        workspaceId: "wsp_ext",
        assignments: [
          {
            id: "asg_planner",
            principal: { kind: "user", id: "planner@firm.example" },
            role: "editor",
            scope: "workspace",
            objectId: "",
          },
          {
            id: "asg_peer",
            principal: { kind: "user", id: "reviewer@firm.example" },
            role: "editor",
            scope: "workspace",
            objectId: "",
          },
        ],
        groups: [],
        dynamicViews: [],
      }),
    });
    assert.equal(permRes.status, 200);

    const createRes = await fetch(`${httpUrl}/draft-spaces`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ext-admin" },
      body: JSON.stringify({ title: "Bridge Package", identity: "planner@firm.example", hostCode: "ext-host" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { spaceId: string };
    assert.ok(serverEvents.some((e) => e.event === "draftspace.created" && e.target === created.spaceId));

    await ws.open();
    await wsPeer.open();
    ws.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: "doc:proj/ext-1",
      clientId: "cli-1",
      token: "",
      identity: "planner@firm.example",
      presence: { name: "Planner", color: "#0a0" },
    });
    wsPeer.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: "doc:proj/ext-1",
      clientId: "cli-2",
      token: "",
      identity: "reviewer@firm.example",
      presence: { name: "Reviewer", color: "#00a" },
    });
    await ws.nextOf("welcome");
    await wsPeer.nextOf("welcome");

    ws.send({
      t: "commentOp",
      ops: [
        {
          kind: "post",
          commentId: "c1",
          rowId: null,
          parentId: null,
          author: "planner@firm.example",
          at: 100,
          body: "Check @reviewer@firm.example on beam schedule",
          stamp: { ts: 100, author: "planner@firm.example" },
        },
      ],
    });
    await wsPeer.nextOf("commentOp");

    ws.send({
      t: "draftPush",
      branch: DRAFT_TRUNK,
      deltas: [
        {
          label: "Draw beam",
          time: 100,
          author: "planner@firm.example",
          before: [{ id: "e1", type: "line", a: { x: 0, y: 0 } }],
          after: [{ id: "e1", type: "line", a: { x: 10, y: 0 } }],
        },
      ],
    });
    await ws.nextOf("draftLog");

    ws.send({ t: "draftBranch", name: "alt-option", from: DRAFT_TRUNK, forkSeq: 1 });
    await ws.nextOf("draftBranches");

    ws.send({
      t: "chatSend",
      id: "chat-1",
      body: "Ready for @lead check",
    });
    const chatFrame = await ws.nextOf("chatMessage");
    assert.equal(chatFrame.message.id, "chat-1");

    const kinds = roomEvents.map((e) => e.kind);
    assert.ok(kinds.includes("comment.ops"));
    assert.ok(kinds.includes("draft.push"));
    assert.ok(kinds.includes("draft.branch"));
    assert.ok(kinds.includes("chat.message"));

    const chatEv = roomEvents.find((e): e is Extract<RoomDomainEvent, { kind: "chat.message" }> => e.kind === "chat.message");
    assert.equal(chatEv?.actor, "planner@firm.example");
    assert.equal(chatEv?.roomId, "doc:proj/ext-1");
  } finally {
    ws.close();
    wsPeer.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AMED_BLOB_DIR, extraCapabilities, and handleExtraHttp compose cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-ext-host-"));
  const blobDir = join(tmpdir(), `amed-ext-blobs-${process.pid}-${Date.now()}`);
  const server = await startSelfHostedServer(baseConfig(dir, { blobDir }), {
    extraCapabilities: { customAddon: { enabled: true } },
    handleExtraHttp(req, res, url) {
      if (req.method === "GET" && url.pathname === "/custom/ping") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, addon: "custom" }));
        return true;
      }
      return false;
    },
  });

  try {
    const httpUrl = server.url.replace(/^ws/, "http");
    const info = (await (await fetch(`${httpUrl}/info`)).json()) as { capabilities?: { customAddon?: { enabled: boolean } } };
    assert.equal(info.capabilities?.customAddon?.enabled, true);

    const customRes = await fetch(`${httpUrl}/custom/ping`);
    assert.equal(customRes.status, 200);
    assert.deepEqual(await customRes.json(), { ok: true, addon: "custom" });

    const missRes = await fetch(`${httpUrl}/custom/missing`);
    assert.equal(missRes.status, 404);

    // Upload a Draft Space asset and confirm it is stored externally and reflected in diagnostics
    const createRes = await fetch(`${httpUrl}/draft-spaces`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer ext-admin" },
      body: JSON.stringify({ title: "Site Plan", identity: "planner@firm.example", hostCode: "ext-host" }),
    });
    assert.equal(createRes.status, 201);
    const { code, hostKey } = (await createRes.json()) as { spaceId: string; code: string; hostKey: string };

    const joinRes = await fetch(`${httpUrl}/draft-spaces/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, identity: "planner@firm.example", hostKey }),
    });
    assert.equal(joinRes.status, 200);
    const { spaceId, ticket } = (await joinRes.json()) as { spaceId: string; ticket: string };

    const assetBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const assetSha = createHash("sha256").update(assetBytes).digest("hex");
    const upRes = await fetch(
      `${httpUrl}/draft-spaces/${spaceId}/assets?name=xref.dwg&sha256=${assetSha}&contentType=application%2Foctet-stream`,
      {
        method: "PUT",
        headers: { authorization: `Bearer ${ticket}` },
        body: assetBytes,
      },
    );
    assert.equal(upRes.status, 201);

    const diagRes = await fetch(`${httpUrl}/admin/diagnostics`, {
      headers: { authorization: "Bearer ext-admin" },
    });
    assert.equal(diagRes.status, 200);
    const diag = (await diagRes.json()) as {
      storage: {
        blobDir: string | null;
        blobDirBytes: number;
        blobStats: { inlineCount: number; externalCount: number; externalBytes: number };
      };
    };
    assert.equal(diag.storage.blobDir, blobDir);
    assert.ok(diag.storage.blobDirBytes >= 5);
    assert.equal(diag.storage.blobStats.inlineCount, 0);
    assert.equal(diag.storage.blobStats.externalCount, 1);
    assert.equal(diag.storage.blobStats.externalBytes, 5);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(blobDir, { recursive: true, force: true });
  }
});
