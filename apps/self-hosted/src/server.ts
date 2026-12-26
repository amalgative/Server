/**
 * Amalgative self-hosted collaboration server (Apache-2.0 open source).
 *
 * A single Node process a team runs on their own box to host Amalgative Redline,
 * Amalgative Draft, and Amalgative Sequence collaborations. It wires the shared room
 * engine (@amalgative/sync-core) to SQLite persistence (@amalgative/storage) behind
 * the shared WebSocket host (@amalgative/ws-host), with Huddles, Plan Rooms,
 * Draft Spaces, the /admin console, optional Identity, and an optional Web PKI CORS relay.
 *
 * Env: see ./config.ts. Quick start:
 *   npm run self-hosted
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { createServer as createHttpsServer } from "node:https";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { SqliteStore, LinkRateLimiter, type BlobStore } from "@amalgative/storage";
import { LOGIN_HTML } from "./loginPage.ts";
import { createHuddleService, loadOrCreateHuddleSecret } from "./huddles.ts";
import { createPlanroomService, type PlanroomService } from "./planrooms.ts";
import { createDraftSpaceService } from "./draftSpaces.ts";
import { startSweeper } from "./huddleSweeper.ts";
import { createMailer, mailStatusLine, parseMailSettings } from "./mail.ts";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { attachWsHost, type Authorizer, type RoomDomainEventListener } from "@amalgative/ws-host";
import { checkRoomCode } from "@amalgative/licensing";
import {
  PRODUCT_SCHEMA_VERSIONS,
  huddleIdOfRoom,
  planroomIdOfRoom,
  draftSpaceIdOfRoom,
  artifactHeaders,
  hashSecret,
  linkVerdict,
  refusalMessage,
  refusalStatus,
  safeFilename,
  type ClaimsRoleMapper,
  type Grant,
} from "@amalgative/protocol";
import { resolveGrant } from "@amalgative/protocol";
import { loadConfig, type SelfHostedConfig } from "./config.ts";
import { createAuthService, type AuthService } from "./auth.ts";
import { createWebhookService, type ServerDomainEventListener } from "./webhooks.ts";
import { formatPrometheusMetrics, logLine, runScheduledBackup } from "./ops.ts";
import { resolveBootLicense, LicenseError, BUILD_POLICY, betaStatusLine } from "./license.ts";
import { PACKAGED } from "./build.ts";
import { lanAddresses, prepareLaunch, launchBanner, type LaunchPlan } from "./firstRun.ts";
import { AdminEventBus, LogBuffer } from "./liveEvents.ts";
import { startMdnsResponder, type MdnsHandle } from "./mdns.ts";
import { createPkiRelayHandler, matchPkiRoute } from "./pkiRelay.ts";
import { createUploadService, MAX_CHUNK_BYTES } from "./uploads.ts";
import {
  computeStorageBytes,
  dirBytes,
  downloadContentType,
  endHtml,
  fileBytes,
  HTML_SECURITY_HEADERS,
  isAdminOperator,
  isWorkspaceManager,
  json,
  MAX_JSON_BODY,
  MAX_MANIFEST_BODY,
  NAME,
  page,
  passwordPage,
  readBody,
  readPdfCapped,
  readRaw,
  resolveAdminAccess,
  serviceDisabled,
  storageQuotaExceeded,
  VERSION,
  type HttpCtx,
} from "./routes/httpUtils.ts";
import { createServiceRegistry } from "./services.ts";
import { handleAuthHttp } from "./routes/auth.ts";
import { handlePlanroomHttp } from "./routes/planroom.ts";
import { handleDavAndSpaces } from "./routes/dav.ts";
import { handleDraftSpaceHttp } from "./routes/draftSpace.ts";
import { handleAdminHttp } from "./routes/admin.ts";
import { handleMcpHttp } from "./routes/mcp.ts";
import { handleSignRequests } from "./routes/signRequests.ts";
import { handleOpenResource } from "./routes/openResource.ts";
import { handleMailAutoReplyHttp } from "./routes/mailAutoReply.ts";
import { handleRecordHttp } from "./routes/record.ts";
import { createMailAutoReplyService } from "./mailAutoReply.ts";

export interface ServerHandle {
  url: string;
  port: number;
  manager: RoomManager;
  /** Mint a join code for a room (used by the admin API + tests). */
  createRoomCode(roomId: string): string;
  close(): Promise<void>;
}

export interface SelfHostedExtensions {
  claimsMapper?: ClaimsRoleMapper;
  onRoomEvent?: RoomDomainEventListener;
  onServerEvent?: ServerDomainEventListener;
  extraCapabilities?: Record<string, unknown>;
  handleExtraHttp?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> | boolean;
  extraDirectoryMembers?: () => Promise<Array<{ id: string; role: string; handle?: string | null }>>;
  extraCalendarEvents?: () => Promise<Array<{ uid: string; summary: string; description?: string; date: string; endDate?: string; categories?: string }>>;
  recordBlobStore?: BlobStore;
  checkStorageQuota?: (incomingBytes: number) => Promise<string | null> | string | null;
  disableMailAutoReply?: boolean;
}

/** Build + start the server under Apache-2.0 (no license key required). */
export async function startSelfHostedServer(
  config: SelfHostedConfig,
  extensions?: SelfHostedExtensions,
): Promise<ServerHandle> {
  const logFmt = config.logFormat ?? "text";
  const logBuffer = new LogBuffer();
  const adminEvents = new AdminEventBus();
  const emitLog = (level: "info" | "warn" | "error", scope: string, message: string): void => {
    logLine(logFmt, level, scope, message);
    const entry = logBuffer.push(level, scope, message);
    adminEvents.publish("log", entry);
  };
  const entitlement = resolveBootLicense(config);
  emitLog("info", NAME, `${VERSION} (Apache-2.0 open source)`);
  const beta = betaStatusLine(BUILD_POLICY);
  if (beta) emitLog("info", NAME, beta.line);

  /* Huddle email (§A9.1). Bad settings fail boot rather than silently turning mail off. */
  const mailSettings = parseMailSettings({ smtpUrl: config.smtpUrl, mailFrom: config.mailFrom, publicUrl: config.publicUrl });
  if (!mailSettings.ok) throw new Error(`email settings are invalid:\n  - ${mailSettings.errors.join("\n  - ")}`);
  emitLog("info", NAME, mailStatusLine(mailSettings.config));
  const mailer = createMailer(mailSettings.config);
  const mailStatus = mailStatusLine(mailSettings.config);

  mkdirSync(config.dataDir, { recursive: true });
  const dbPath = join(config.dataDir, "rooms.db");
  const pendingRestorePath = join(config.dataDir, "rooms.db.pending-restore");
  if (existsSync(pendingRestorePath)) {
    let pendingOk = false;
    try {
      const checkDb = new DatabaseSync(pendingRestorePath, { readOnly: true });
      try {
        const res = checkDb.prepare("PRAGMA integrity_check").get();
        pendingOk = (res ? Object.values(res)[0] : null) === "ok";
      } finally {
        checkDb.close();
      }
    } catch {
      pendingOk = false;
    }
    if (pendingOk) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19);
      if (existsSync(dbPath)) {
        const backupsDir = join(config.dataDir, "backups");
        mkdirSync(backupsDir, { recursive: true });
        copyFileSync(dbPath, join(backupsDir, `pre-startup-swap-${stamp}.sqlite`));
      }
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      renameSync(pendingRestorePath, dbPath);
      emitLog("warn", NAME, `applied staged database restore -> rooms.db (previous DB archived in backups/)`);
    } else {
      renameSync(pendingRestorePath, `${pendingRestorePath}.invalid`);
      emitLog("error", NAME, `staged restore failed PRAGMA integrity_check; moved to rooms.db.pending-restore.invalid`);
    }
  }
  const store = new SqliteStore(
    dbPath,
    config.blobDir ? { blobDir: config.blobDir } : undefined,
  );
  emitLog("info", NAME, `blob storage: ${config.blobDir ? `external (${config.blobDir})` : "sqlite (rooms.db)"}`);
  const webhooks = createWebhookService({
    store,
    dev: config.dev,
    onEvent: (ev) => {
      adminEvents.publish("audit", ev);
      extensions?.onServerEvent?.(ev);
    },
  });
  const metrics = { httpRequestsTotal: 0 };
  const manager = new RoomManager(store, {
    ...DEFAULT_MANAGER_CONFIG,
    maxMembers: config.maxMembersPerRoom,
    graceFor: (roomId) => (huddleIdOfRoom(roomId) || planroomIdOfRoom(roomId) ? Infinity : DEFAULT_MANAGER_CONFIG.tombstoneGraceMs),
  });

  const secret = loadOrCreateHuddleSecret(config.dataDir);
  let planroomsRef: PlanroomService | null = null;
  let authRef: AuthService | null = null;
  const resolveVouchedSession = (rawToken: string): { identity: string } | null => {
    if (!authRef) return null;
    const sv = authRef.verifySession(rawToken);
    return sv.kind === "valid" ? { identity: sv.session.identity } : null;
  };
  const huddles = createHuddleService({
    onFinished: (huddleId) => {
      planroomsRef?.attachFinished(huddleId);
      webhooks.emit({ actor: "huddle", action: "huddle.finished", target: huddleId });
    },
    store,
    secret,
    hostCode: config.hostCode ?? "",
    rooms: manager,
    links: { store, workspaceId: config.workspaceId },
    publicUrl: mailSettings.config.publicUrl,
    mailer,
  });
  const planrooms = createPlanroomService({
    store,
    secret,
    hostCode: config.hostCode ?? "",
    dataDir: config.dataDir,
    rooms: manager,
    links: { store, workspaceId: config.workspaceId },
    publicUrl: mailSettings.config.publicUrl,
    huddles: { create: (raw, opts) => huddles.create(raw, opts) },
    mailer,
    resolveSession: resolveVouchedSession,
  });
  planroomsRef = planrooms;
  const draftSpaces = createDraftSpaceService({
    store,
    secret,
    hostCode: config.hostCode ?? "",
    rooms: manager,
    resolveSession: resolveVouchedSession,
  });
  let mailAutoReplyRef: ReturnType<typeof createMailAutoReplyService> | undefined;
  const services = createServiceRegistry({
    config,
    store,
    lockedOff: extensions?.disableMailAutoReply
      ? { mailAutoReply: "24/7 mail auto-reply is locked off on multi-tenant Cloud" }
      : undefined,
    onChange: (key, enabled) => {
      if (key === "mailAutoReply") {
        if (enabled) mailAutoReplyRef?.start();
        else mailAutoReplyRef?.shutdown();
      }
      if (key === "pkiRelay") {
        emitLog("info", NAME, `pki relay toggled ${enabled ? "on" : "off"}`);
      }
    },
  });

  const uploads = createUploadService({
    dataDir: config.dataDir,
    publicUrl: config.publicUrl ?? null,
    maxPdfMb: config.maxPdfMb ?? 250,
    checkStorageQuota: async (incomingBytes) => {
      const capMb = config.maxStorageMb ?? 0;
      if (capMb > 0) {
        const { totalBytes } = computeStorageBytes(config.dataDir, config.blobDir);
        if (totalBytes + Math.max(0, incomingBytes) > capMb * 1024 * 1024) {
          return `server storage quota exceeded (${capMb} MB cap)`;
        }
      }
      if (extensions?.checkStorageQuota) {
        return (await extensions.checkStorageQuota(incomingBytes)) ?? null;
      }
      return null;
    },
    huddles,
    planrooms,
    draftSpaces,
    onPlanroomCheckin: (target) => webhooks.emit({ actor: "planroom", action: "planroom.checkin", target }),
    authorizeMailShare: (req) => {
      const hdr = req.headers.authorization;
      const m = typeof hdr === "string" ? /^Bearer\s+(.+)$/i.exec(hdr.trim()) : null;
      const tok = m ? m[1]!.trim() : "";
      if (!tok) return false;
      if (config.adminToken && tok === config.adminToken) return true;
      if (store.findActiveScopedToken(hashSecret(tok), config.workspaceId, "admin-ops")) return true;
      return tok.startsWith("ams_") && resolveVouchedSession(tok) !== null;
    },
    disabledServiceForTarget: (target) => {
      if (target === "huddle" || target === "planroom" || target === "planroom-checkin") {
        return services.isEnabled("redline") ? null : "redline";
      }
      if (target === "draft-asset") {
        return services.isEnabled("draft") ? null : "draft";
      }
      if (target === "mail-share") {
        return services.isEnabled("mailShares") ? null : "mailShares";
      }
      return null;
    },
  });

  const stopPlanroomRetention = planrooms.startRetention();
  const stopSweeper = startSweeper(store, { rooms: manager });
  const mailAutoReply = extensions?.disableMailAutoReply
    ? undefined
    : createMailAutoReplyService({
        store,
        secret,
        pollIntervalSeconds: config.autoReplyPollSeconds ?? 60,
        onLog: (level, msg) => emitLog(level, "mail-auto-reply", msg),
      });
  mailAutoReplyRef = mailAutoReply;
  if (services.isEnabled("mailAutoReply")) {
    mailAutoReply?.start();
  }
  const warnPurges = (): void =>
    void huddles.warnPurges().catch((e) => console.error(`[${NAME}] purge warnings failed: ${e instanceof Error ? e.message : String(e)}`));
  const warnTimer = setInterval(warnPurges, 60 * 60_000);
  warnTimer.unref();
  warnPurges();

  const backupHours = config.backupIntervalHours ?? 0;
  const backupTimer =
    backupHours > 0
      ? setInterval(() => {
          try {
            const res = runScheduledBackup(store, config.dataDir, config.backupKeep ?? 7);
            webhooks.emit({ actor: "system", action: "backup.completed", target: res.path, detail: `pruned=${res.pruned}` });
          } catch (e) {
            logLine(logFmt, "error", NAME, `scheduled backup failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }, Math.max(1, backupHours) * 3_600_000)
      : null;
  backupTimer?.unref();

  const maintenanceTimer = setInterval(() => {
    try {
      store.runMaintenance({ now: Date.now(), auditRetentionDays: config.auditRetentionDays ?? 90 });
      if (config.blobDir) store.gcExternalBlobs();
      uploads.sweep();
    } catch (e) {
      logLine(logFmt, "warn", NAME, `maintenance failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, 6 * 3_600_000);
  maintenanceTimer.unref();

  const roomCodes = new Map<string, string>();
  const createRoomCode = (roomId: string): string => {
    const code = randomBytes(4).toString("hex");
    roomCodes.set(roomId, code);
    return code;
  };

  const authorize: Authorizer = async (hello, ref) => {
    if (config.maxRooms > 0 && !manager.has(ref.room) && manager.size() >= config.maxRooms) {
      return { ok: false, code: "room_full", message: "server at room capacity" };
    }
    if ((huddleIdOfRoom(ref.room) || planroomIdOfRoom(ref.room) || hello.product === "redline") && !services.isEnabled("redline")) {
      return { ok: false, code: "unauthorized", message: "Redline service is disabled on this server" };
    }
    if ((draftSpaceIdOfRoom(ref.room) || hello.product === "draft") && !services.isEnabled("draft")) {
      return { ok: false, code: "unauthorized", message: "Draft service is disabled on this server" };
    }
    if ((ref.room.startsWith("sheet:") || hello.product === "sequence") && !services.isEnabled("sequence")) {
      return { ok: false, code: "unauthorized", message: "Sequence service is disabled on this server" };
    }
    const huddleVerdict = await huddles.admitToRoom(hello.token, ref.room);
    if (huddleVerdict) {
      return huddleVerdict.ok
        ? { ok: true, role: huddleVerdict.role, context: huddleVerdict.context }
        : { ok: false, code: "unauthorized", message: huddleVerdict.message };
    }

    const planroomVerdict = await planrooms.admitToRoom(hello.token, ref.room);
    if (planroomVerdict) {
      return planroomVerdict.ok
        ? { ok: true, role: planroomVerdict.role, context: planroomVerdict.context }
        : { ok: false, code: "unauthorized", message: planroomVerdict.message };
    }

    const draftSpaceVerdict = await draftSpaces.admitToRoom(hello.token, ref.room);
    if (draftSpaceVerdict) {
      return draftSpaceVerdict.ok
        ? { ok: true, role: draftSpaceVerdict.role, identity: draftSpaceVerdict.identity, context: draftSpaceVerdict.context }
        : { ok: false, code: "unauthorized", message: draftSpaceVerdict.message };
    }

    const sessionVerdict = auth.verifySession(hello.token);
    if (sessionVerdict.kind === "invalid") {
      return { ok: false, code: "unauthorized", message: "invalid or expired session token" };
    }
    if (sessionVerdict.kind === "valid") {
      const vouchedIdentity = sessionVerdict.session.identity;
      const member = store.getMember(vouchedIdentity);
      if (config.allowlistOnly && !member) {
        return { ok: false, code: "unauthorized", message: "not on the allowlist" };
      }
      const grant = await sheetGrantFor(vouchedIdentity, ref.room);
      return {
        ok: true,
        role: member?.role ?? "editor",
        identity: vouchedIdentity,
        ...(grant ? { grant } : {}),
      };
    }
    if (auth.mode === "required") {
      return { ok: false, code: "unauthorized", message: "sign-in session token required" };
    }

    const expected = roomCodes.get(ref.room) ?? config.joinCode;
    if (expected && !checkRoomCode(hello.token, expected)) {
      return { ok: false, code: "unauthorized", message: "bad join code" };
    }
    const identity = hello.identity?.trim();
    const member = identity ? store.getMember(identity) : null;
    if (config.allowlistOnly && !member) {
      return { ok: false, code: "unauthorized", message: "not on the allowlist" };
    }
    const grant = await sheetGrantFor(identity, ref.room);
    return { ok: true, role: member?.role ?? "editor", ...(grant ? { grant } : {}) };
  };

  async function sheetGrantFor(identity: string | undefined, roomId: string): Promise<Grant | null> {
    if (!identity) return null;
    const model = await store.loadPermissions(config.workspaceId);
    if (!model) return null;
    const room = await manager.get(roomId);
    const state = room.sheetStateForHost(config.workspaceId);
    return resolveGrant({
      model,
      path: { workspace: config.workspaceId },
      reader: { id: identity },
      sheet: state,
    });
  }

  const adminHtml = readFileSync(new URL("./admin.html", import.meta.url), "utf8");
  const startedAt = Date.now();
  const useTls = !!(config.tlsCertPath && config.tlsKeyPath);
  const runtime = { port: config.port, useTls };
  const linkLimiter = new LinkRateLimiter();
  const huddleLimiter = new LinkRateLimiter();
  const planroomLimiter = new LinkRateLimiter();
  const draftSpaceLimiter = new LinkRateLimiter();
  const pkiLimiter = new LinkRateLimiter();
  const authLimiter = new LinkRateLimiter();
  const adminFailLimiter = new LinkRateLimiter({ perWindow: 15, windowMs: 60_000 });
  const pkiRelayHandler = createPkiRelayHandler({
    origin: config.pkiRelayOrigin,
    timeoutMs: config.pkiRelayTimeoutMs,
    limiter: pkiLimiter,
  });
  logLine(logFmt, "info", NAME, `pki relay: ${services.isEnabled("pkiRelay") ? "on (/pki/{tsa,ocsp,crl,aia})" : "off"}`);
  const auth = createAuthService({
    config,
    store,
    secret,
    mailer,
    publicUrl: mailSettings.config.publicUrl,
    runtime,
    limiter: authLimiter,
    claimsMapper: extensions?.claimsMapper,
  });
  emitLog("info", NAME, `auth: ${auth.statusLine()}`);
  authRef = auth;
  const handler = (req: IncomingMessage, res: ServerResponse) =>
    handleHttp(req, res, {
      manager,
      config,
      createRoomCode,
      sheetGrantFor,
      entitlement,
      adminHtml,
      store,
      linkLimiter,
      huddles,
      huddleLimiter,
      planrooms,
      planroomLimiter,
      draftSpaces,
      draftSpaceLimiter,
      auth,
      webhooks,
      metrics,
      adminFailLimiter,
      mailer,
      mailStatus,
      startedAt,
      runtime,
      pkiRelayHandler,
      extraCapabilities: extensions?.extraCapabilities,
      handleExtraHttp: extensions?.handleExtraHttp ?? null,
      extraDirectoryMembers: extensions?.extraDirectoryMembers,
      extraCalendarEvents: extensions?.extraCalendarEvents,
      recordBlobStore: extensions?.recordBlobStore,
      checkStorageQuota: extensions?.checkStorageQuota,
      logBuffer,
      adminEvents,
      uploads,
      mailAutoReply,
      mailAutoReplyDisabled: Boolean(extensions?.disableMailAutoReply),
      services,
    });
  const httpServer: Server = useTls
    ? createHttpsServer({ cert: readFileSync(config.tlsCertPath!), key: readFileSync(config.tlsKeyPath!) }, handler)
    : createHttpServer(handler);

  const wss = attachWsHost(httpServer, {
    manager,
    authorize,
    writeGate: async (room, kind, context) =>
      planroomIdOfRoom(room)
        ? planrooms.writeGate(room, kind, context)
        : draftSpaceIdOfRoom(room)
          ? draftSpaces.writeGate(room, kind)
          : huddles.writeGate(room, kind, context),
    writeGateNow: (room, kind) => huddles.writeGateNow(room, kind),
    onJoin: (room, peer, context) => {
      adminEvents.publish("rooms", { room, clientId: peer.clientId });
      return planroomIdOfRoom(room) ? planrooms.onJoin(room, peer, context) : huddles.onJoin(room, peer, context);
    },
    onActivity: (room, clientId, kind, context) => {
      if (!planroomIdOfRoom(room)) huddles.onActivity(room, clientId, kind, context);
    },
    onDomainEvent: (ev) => {
      if (ev.kind === "draft.push") {
        webhooks.emit({ actor: ev.actor, action: "draft.push", target: `${ev.roomId}:${ev.branch}`, detail: `${ev.count} deltas` });
      } else if (ev.kind === "draft.branch") {
        webhooks.emit({ actor: ev.actor, action: "draft.branch", target: `${ev.roomId}:${ev.branch}` });
      }
      extensions?.onRoomEvent?.(ev);
    },
  });

  await new Promise<void>((resolve) => httpServer.listen(config.port, config.host, resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : config.port;
  runtime.port = port;
  const scheme = useTls ? "wss" : "ws";
  const url = `${scheme}://${config.host}:${port}`;
  emitLog("info", NAME, `listening on ${url}  (${useTls ? "https" : "http"}://${config.host}:${port}/health)`);

  let mdnsHandle: MdnsHandle | null = null;
  if (config.mdns) {
    mdnsHandle = await startMdnsResponder({
      port,
      ipv4s: lanAddresses(),
      version: VERSION,
      tls: useTls,
      pkiRelay: !!config.pkiRelay,
      workspaceId: config.workspaceId,
      onWarn: (msg) => emitLog("warn", NAME, msg),
    });
    if (mdnsHandle) emitLog("info", NAME, `mDNS discovery enabled (_amalgative._tcp.local -> :${port})`);
  }

  return {
    url,
    port,
    manager,
    createRoomCode,
    async close() {
      adminEvents.close();
      if (mdnsHandle) await mdnsHandle.close();
      huddles.shutdown();
      planrooms.shutdown();
      mailAutoReply?.shutdown();
      webhooks.shutdown();
      clearInterval(warnTimer);
      if (backupTimer) clearInterval(backupTimer);
      clearInterval(maintenanceTimer);
      await stopSweeper();
      await stopPlanroomRetention();

      // Gracefully notify active WebSocket clients (1001 Going Away) and wait briefly before forcing close.
      if (wss.clients.size > 0) {
        for (const ws of wss.clients) {
          if (ws.readyState === 1) {
            try {
              ws.close(1001, "server_shutdown");
            } catch {
              /* ignore */
            }
          }
        }
        const deadline = Date.now() + 500;
        while (wss.clients.size > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        for (const ws of wss.clients) {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));

      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await manager.shutdown();
      await store.close();
    },
  };
}

function handleHttp(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): void {
  ctx.metrics.httpRequestsTotal++;
  res.setHeader("x-content-type-options", "nosniff");
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;

  if (p === "/mcp") {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, x-amalgative-identity",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
    if (!ctx.services.isEnabled("mcp")) return serviceDisabled(res, "mcp");
    return handleMcpHttp(req, res, ctx);
  }

  if (p === "/admin" || p.startsWith("/admin/") || p === "/workspace" || p.startsWith("/workspace/")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
    if (p.startsWith("/admin/")) {
      const managerAllowed = p === "/admin/permissions" || p === "/admin/links" || p === "/admin/links/revoke";
      const ok = !!resolveAdminAccess(req, ctx) || (managerAllowed && isWorkspaceManager(req, ctx));
      if (!ok) {
        if (!ctx.adminFailLimiter.allow(`admin:${req.socket.remoteAddress ?? "?"}`, Date.now())) {
          return json(res, 429, { error: "too many failed admin auth attempts" });
        }
        return json(res, 401, { error: "unauthorized" });
      }
    }
  }

  if (p === "/auth" || p.startsWith("/auth/")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
    return handleAuthHttp(req, res, url, ctx);
  }

  if (p === "/huddles" || p.startsWith("/huddles/")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    res.setHeader("access-control-expose-headers", "etag");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, if-none-match",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
  }

  if (ctx.services.isEnabled("pkiRelay") && ctx.pkiRelayHandler && matchPkiRoute(p)) {
    void ctx.pkiRelayHandler(req, res, url).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal" });
    });
    return;
  }

  if (ctx.uploads?.handleHttp(req, res, url)) return;
  if (handleDavAndSpaces(req, res, url, ctx)) return;
  if (handleMailAutoReplyHttp(req, res, url, ctx)) return;
  if (handleSignRequests(req, res, url, ctx)) return;
  if (handleRecordHttp(req, res, url, ctx)) return;
  if (handleOpenResource(req, res, url, ctx)) return;
  if (p === "/planrooms" || p.startsWith("/planrooms/")) return handlePlanroomHttp(req, res, url, ctx);
  if (p === "/draft-spaces" || p.startsWith("/draft-spaces/")) return handleDraftSpaceHttp(req, res, url, ctx);

  if (p.startsWith("/admin/") && handleAdminHttp(req, res, url, ctx)) return;

  if (p === "/huddles" || p.startsWith("/huddles/")) {
    if (!ctx.services.isEnabled("redline")) return serviceDisabled(res, "redline");
  }

  if (req.method === "POST" && p === "/huddles") {
    return readBody(req, res, (body) => {
      ctx.huddles
        .create(body, { admin: isAdminOperator(req, ctx) })
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "POST" && p === "/huddles/join") {
    const who = `join:${req.socket.remoteAddress ?? "?"}`;
    if (!ctx.huddleLimiter.allow(who, Date.now())) return json(res, 429, { reason: "rate-limited" });
    return readBody(req, res, (body) => {
      ctx.huddles
        .join(body)
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  const chatRoute = /^\/huddles\/(h-[a-z2-7]{16})\/chat$/.exec(p);
  if (chatRoute) {
    const [, huddleId] = chatRoute as unknown as [string, string];
    const authorization = req.headers.authorization;
    if (req.method === "GET") {
      const beforeRaw = url.searchParams.get("before");
      const limitRaw = url.searchParams.get("limit");
      const before = beforeRaw !== null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
      const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
      return void ctx.huddles
        .listChat({ huddleId, authorization, before, limit })
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method === "POST") {
      return readBody(req, res, (body) => {
        ctx.huddles
          .postChat({ huddleId, authorization, body })
          .then((r) => json(res, r.status, r.body))
          .catch(() => json(res, 500, { error: "internal" }));
      });
    }
    return json(res, 405, { error: "method not allowed" });
  }

  const presenterRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(presenter|presenter\/at|follow)$/.exec(p);
  if (presenterRoute) {
    const [, huddleId, what] = presenterRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => {
      const run =
        what === "presenter"
          ? ctx.huddles.setPresenter({ huddleId, authorization, body })
          : what === "presenter/at"
            ? ctx.huddles.presenterAt({ huddleId, authorization, body })
            : ctx.huddles.follow({ huddleId, authorization, body });
      run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  const inviteRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(invites|invites\/remove|mode)$/.exec(p);
  if (inviteRoute) {
    const [, huddleId, what] = inviteRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    if (req.method === "GET" && what === "invites") {
      return void ctx.huddles.listInvites({ huddleId, authorization }).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => {
      const run =
        what === "invites"
          ? ctx.huddles.putInvite({ huddleId, authorization, body })
          : what === "invites/remove"
            ? ctx.huddles.removeInvite({ huddleId, authorization, body })
            : ctx.huddles.setMode({ huddleId, authorization, body });
      run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  const linksRoute = /^\/huddles\/(h-[a-z2-7]{16})\/links(\/revoke)?$/.exec(p);
  if (linksRoute) {
    const [, huddleId, revoke] = linksRoute as unknown as [string, string, string | undefined];
    const authorization = req.headers.authorization;
    if (req.method === "GET" && !revoke) {
      return void ctx.huddles.listLinks({ huddleId, authorization }).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => {
      (revoke ? ctx.huddles.revokeLink({ huddleId, authorization, body }) : ctx.huddles.mintLinks({ huddleId, authorization, body }))
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  const lifeRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(finish|cancel|complete|reopen|delete|retention|verification)$/.exec(p);
  if (lifeRoute) {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    const [, huddleId, verb] = lifeRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    return readBody(
      req,
      res,
      (body) => {
        const h = ctx.huddles;
        const run =
          verb === "finish"
            ? h.finish({ huddleId, authorization })
            : verb === "cancel"
              ? h.cancel({ huddleId, authorization })
              : verb === "complete"
                ? h.complete({ huddleId, authorization, manifest: body })
                : verb === "reopen"
                  ? h.reopen({ huddleId, authorization, body })
                  : verb === "delete"
                    ? h.remove({ huddleId, authorization })
                    : verb === "verification"
                      ? h.setVerification({ huddleId, authorization, body })
                      : h.setRetention({ huddleId, authorization, body });
        run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
      },
      verb === "complete" ? MAX_MANIFEST_BODY : MAX_JSON_BODY,
    );
  }

  const artifactRoute = /^\/huddles\/(h-[a-z2-7]{16})\/rounds\/([1-9][0-9]{0,5})\/artifacts\/([^/]{1,400})$/.exec(p);
  if (artifactRoute) {
    if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
    const [, huddleId, round, rawName] = artifactRoute as unknown as [string, string, string, string];
    let name: string;
    try {
      name = decodeURIComponent(rawName);
    } catch {
      return json(res, 400, { reason: "not an artifact name" });
    }
    const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;
    return readPdfCapped(req, res, cap, (bytes, sha256) => {
      ctx.huddles
        .putArtifact({ huddleId, round: Number(round), name, bytes, sha256, authorization: req.headers.authorization })
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  const docRoute = /^\/huddles\/(h-[a-z2-7]{16})\/documents\/([A-Za-z0-9_-]{1,64})(\/pdf|\/update|\/final)?$/.exec(p);
  if (docRoute) {
    const [, huddleId, docId, tail] = docRoute as unknown as [string, string, string, string | undefined];
    if (req.method === "PUT" && !tail) {
      const quotaErr = storageQuotaExceeded(ctx, Number(req.headers["content-length"]) || 0);
      if (quotaErr) return json(res, 413, { reason: quotaErr });
      const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;
      return readPdfCapped(req, res, cap, (bytes, sha256) => {
        const postQuotaErr = storageQuotaExceeded(ctx, bytes.byteLength);
        if (postQuotaErr) return json(res, 413, { reason: postQuotaErr });
        ctx.huddles
          .putDocument({ huddleId, docId, name: url.searchParams.get("name") ?? "", pages: url.searchParams.get("pages"), bytes, sha256, authorization: req.headers.authorization })
          .then((r) => json(res, r.status, r.body))
          .catch(() => json(res, 500, { error: "internal" }));
      });
    }
    if (req.method === "GET" && tail === "/pdf") {
      const inm = req.headers["if-none-match"];
      return void ctx.huddles
        .getDocument({ huddleId, docId, authorization: req.headers.authorization, ifNoneMatch: typeof inm === "string" ? inm : undefined })
        .then((r) => {
          if (r.status === 304) {
            res.writeHead(304, { etag: r.etag! });
            return void res.end();
          }
          if (!r.pdf) return json(res, r.status, r.body);
          res.writeHead(200, {
            "content-type": "application/pdf",
            "content-length": String(r.pdf.length),
            etag: r.etag!,
            "cache-control": "private, no-store",
          });
          res.end(Buffer.from(r.pdf));
        })
        .catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method === "GET" && tail === "/final") {
      return void ctx.huddles
        .getFinal({ huddleId, docId, round: Number(url.searchParams.get("round") ?? ""), authorization: req.headers.authorization })
        .then((r) => {
          if (!r.json) return json(res, r.status, r.body);
          res.writeHead(200, { "content-type": "application/json", "content-length": String(r.json.length), "cache-control": "private, no-store" });
          res.end(Buffer.from(r.json));
        })
        .catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method === "POST" && tail === "/update") {
      return readBody(req, res, (body) => {
        ctx.huddles
          .updateDocument({ huddleId, docId, authorization: req.headers.authorization, patch: body })
          .then((r) => json(res, r.status, r.body))
          .catch(() => json(res, 500, { error: "internal" }));
      });
    }
    return json(res, 405, { error: "method not allowed" });
  }

  if (req.method === "GET" && p === "/health") return json(res, 200, { ok: true });

  if (req.method === "GET" && p === "/metrics") {
    if (!ctx.config.metricsEnabled) return json(res, 404, { error: "not found" });
    if (!ctx.config.metricsPublic && !resolveAdminAccess(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const rooms = ctx.manager.describe();
    const clients = rooms.reduce((sum, r) => sum + r.members, 0);
    const dbBase = join(ctx.config.dataDir, "rooms.db");
    const dbBytes = fileBytes(dbBase) + fileBytes(`${dbBase}-wal`) + fileBytes(`${dbBase}-shm`);
    const totalBytes = dirBytes(ctx.config.dataDir);
    const now = Date.now();
    const activeSessions = ctx.store.listAuthSessions().filter((s) => !s.revokedAt && s.expiresAt > now).length;
    const enabledHooks = ctx.webhooks.listWebhooks().filter((w) => w.enabled).length;
    const body = formatPrometheusMetrics({
      version: VERSION,
      uptimeSeconds: (now - ctx.startedAt) / 1000,
      roomsActive: rooms.length,
      clientsConnected: clients,
      storageDbBytes: dbBytes,
      storageTotalBytes: totalBytes,
      httpRequestsTotal: ctx.metrics.httpRequestsTotal,
      webhooksConfigured: enabledHooks,
      authSessionsActive: activeSessions,
    });
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
    res.end(body);
    return;
  }

  if (req.method === "GET" && p === "/info") {
    const scheme = ctx.runtime.useTls ? "https" : "http";
    const reqHost = typeof req.headers.host === "string" && req.headers.host.trim() ? req.headers.host.trim() : `localhost:${ctx.runtime.port}`;
    const baseUrl = (ctx.config.publicUrl || `${scheme}://${reqHost}`).replace(/\/+$/, "");
    const pkiOn = ctx.services.isEnabled("pkiRelay");
    const redlineOn = ctx.services.isEnabled("redline");
    const mailDavOn = ctx.services.isEnabled("mailDav");
    const mailSharesOn = ctx.services.isEnabled("mailShares");
    const mailAutoReplyOn = ctx.services.isEnabled("mailAutoReply");
    const connectParams = new URLSearchParams({ url: baseUrl });
    if (pkiOn) connectParams.set("pki", "/pki");
    const connectUri = `amalgative://connect?${connectParams.toString()}`;
    return json(res, 200, {
      name: NAME,
      version: VERSION,
      build: PACKAGED ? { channel: PACKAGED.channel, releasedOn: PACKAGED.releasedOn } : null,
      rooms: ctx.manager.size(),
      license: "Apache-2.0",
      adminConfigured: !!ctx.config.adminToken,
      connectUri,
      services: ctx.services.snapshot(),
      pkiRelay: { enabled: pkiOn },
      mdns: { enabled: !!ctx.config.mdns, service: "_amalgative._tcp.local" },
      resumableUploads: { enabled: true, endpoint: "/uploads", maxChunkBytes: MAX_CHUNK_BYTES },
      signRequests: { enabled: redlineOn },
      deepLinks: { enabled: true, openPath: "/open/resource", scheme: "amalgative://open" },
      mailIntegration: {
        enabled: mailDavOn || mailSharesOn || mailAutoReplyOn,
        caldavPath: "/caldav/team/",
        carddavPath: "/carddav/directory/",
        spacesPath: "/me/spaces",
        mailShares: mailSharesOn,
        autoReply: mailAutoReplyOn,
      },
      auth: ctx.auth.publicConfig(),
      schemas: PRODUCT_SCHEMA_VERSIONS,
      ...(ctx.extraCapabilities ? { capabilities: ctx.extraCapabilities } : {}),
    });
  }

  if (req.method === "GET" && p === "/admin") {
    res.writeHead(200, HTML_SECURITY_HEADERS);
    res.end(ctx.adminHtml);
    return;
  }

  if (req.method === "GET" && p === "/login") {
    res.writeHead(200, HTML_SECURITY_HEADERS);
    res.end(LOGIN_HTML);
    return;
  }

  if (p.startsWith("/d/") && req.method === "GET") {
    if (!ctx.services.isEnabled("redline")) return serviceDisabled(res, "redline");
    return serveHuddleDownload(res, ctx, p.slice(3));
  }
  if (p.startsWith("/s/") && (req.method === "GET" || req.method === "POST")) {
    if (!ctx.services.isEnabled("redline")) return serviceDisabled(res, "redline");
    return serveShare(req, res, ctx, p.slice(3));
  }
  if (p.startsWith("/p/") && (req.method === "GET" || req.method === "POST")) {
    if (!ctx.services.isEnabled("sequence")) return serviceDisabled(res, "sequence");
    return servePublishedLink(req, res, ctx, decodeURIComponent(p.slice(3)));
  }

  if (req.method === "GET" && p === "/workspace/sheets") {
    if (!ctx.services.isEnabled("sequence")) return serviceDisabled(res, "sequence");
    if (!isWorkspaceManager(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, { workspaceId: ctx.config.workspaceId, sheets: ctx.store.listSheetRoomsSummary() });
  }

  if (ctx.handleExtraHttp) {
    void Promise.resolve(ctx.handleExtraHttp(req, res, url))
      .then((handled) => {
        if (!handled && !res.writableEnded) json(res, 404, { error: "not found" });
      })
      .catch(() => {
        if (!res.writableEnded) json(res, 500, { error: "internal" });
      });
    return;
  }

  json(res, 404, { error: "not found" });
}

function serveHuddleDownload(res: ServerResponse, ctx: HttpCtx, rawToken: string): void {
  let token: string;
  try {
    token = decodeURIComponent(rawToken);
  } catch {
    return endHtml(res, 404, page(refusalMessage("unknown")));
  }
  if (!ctx.linkLimiter.allow(hashSecret(token), Date.now())) {
    res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "60" });
    return void res.end(page("Too many attempts. Try again in a minute."));
  }
  void ctx.huddles
    .resolveDownload(token)
    .then((r) => {
      if (!r.ok) return endHtml(res, refusalStatus(r.reason), page(refusalMessage(r.reason)));
      res.writeHead(200, {
        "content-type": downloadContentType(r.name),
        "content-length": String(r.bytes.length),
        "content-disposition": `attachment; filename="${r.name}"; filename*=UTF-8''${encodeURIComponent(r.name)}`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      });
      res.end(Buffer.from(r.bytes));
    })
    .catch(() => endHtml(res, 500, page("Something went wrong.")));
}

function serveShare(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx, rawToken: string): void {
  let token: string;
  try {
    token = decodeURIComponent(rawToken);
  } catch {
    return endHtml(res, 404, page(refusalMessage("unknown")));
  }
  if (!ctx.linkLimiter.allow(hashSecret(token), Date.now())) {
    res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "60" });
    return void res.end(page("Too many attempts. Try again in a minute."));
  }
  const answer = (password: string | undefined): void => {
    void ctx.planrooms
      .resolveShare(token, password)
      .then((r) => {
        if (!r.ok) {
          const needsPassword = r.reason === "password-required" || r.reason === "password-wrong";
          return endHtml(res, refusalStatus(r.reason), needsPassword ? passwordPage(refusalMessage(r.reason)) : page(refusalMessage(r.reason)));
        }
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-length": String(r.bytes.length),
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox; default-src 'none'",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "content-disposition": `${r.noDownload ? "inline" : "attachment"}; filename="${safeFilename(r.name, "application/pdf")}"`,
        });
        res.end(Buffer.from(r.bytes));
      })
      .catch(() => endHtml(res, 500, page("Something went wrong.")));
  };
  if (req.method === "GET") return answer(undefined);
  readRaw(req, res, 4096, (raw) => answer(new URLSearchParams(raw).get("password") ?? undefined));
}

function servePublishedLink(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx, token: string): void {
  if (!token) return endHtml(res, 404, page(refusalMessage("unknown")));

  const tokenHash = hashSecret(token);
  const now = Date.now();
  if (!ctx.linkLimiter.allow(tokenHash, now)) {
    res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "60" });
    return void res.end(page("Too many attempts. Try again in a minute."));
  }

  const withPassword = (password: string | undefined): void => {
    void ctx.store.findByTokenHash(tokenHash).then(async (link) => {
      const verdict = linkVerdict(link, { capability: "viewSheet", password }, now);
      if (!verdict.ok) {
        const status = refusalStatus(verdict.reason);
        const needsPassword = verdict.reason === "password-required" || verdict.reason === "password-wrong";
        return endHtml(res, status, needsPassword ? passwordPage(refusalMessage(verdict.reason)) : page(refusalMessage(verdict.reason)));
      }

      const artifact = await ctx.store.getArtifact(verdict.link.id);
      if (!artifact) return endHtml(res, 404, page(refusalMessage("unknown")));

      await ctx.store.recordAccess(verdict.link.id, now);
      res.writeHead(200, artifactHeaders(verdict.link, artifact.meta));
      res.end(Buffer.from(artifact.bytes));
    });
  };

  if (req.method === "GET") return withPassword(undefined);

  readRaw(req, res, 4096, (raw) => {
    const password = new URLSearchParams(raw).get("password") ?? undefined;
    withPassword(password);
  });
}

const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) {
  void runFromCommandLine();
}

async function runFromCommandLine(): Promise<void> {
  let plan: LaunchPlan | null = null;
  try {
    if (PACKAGED) {
      plan = prepareLaunch({ build: PACKAGED, bundleDir: dirname(fileURLToPath(import.meta.url)), env: process.env });
    }
    const config = loadConfig(plan ? plan.env : process.env);
    if (plan && !config.settingsFile) {
      config.settingsFile = plan.settingsFile;
    }
    const handle = await startSelfHostedServer(config);
    if (plan && PACKAGED) {
      console.log(
        launchBanner({
          plan,
          layout: PACKAGED.layout,
          version: VERSION,
          licence: betaStatusLine(BUILD_POLICY)?.line ?? null,
          port: handle.port,
          tls: !!(config.tlsCertPath && config.tlsKeyPath),
          bindHost: config.host,
          hostCode: config.hostCode ?? "",
          adminEnabled: !!config.adminToken,
        }),
      );
    }
    let closing = false;
    const stop = (): void => {
      if (closing) return;
      closing = true;
      handle.close().then(() => process.exit(0), () => process.exit(1));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (e) {
    if (e instanceof LicenseError) {
      console.error(`\n[${NAME}] ${PACKAGED ? "" : "LICENSE ERROR: "}${e.message}\n${e.hint}\n`);
    } else {
      console.error(e);
    }
    process.exit(1);
  }
}
