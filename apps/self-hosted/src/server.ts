/**
 * Amalgative self-hosted collaboration server (Apache-2.0 open source).
 *
 * A single Node process a team runs on their own box to host Amalgative Redline,
 * Amalgative Draft, and Amalgative Sequence collaborations. It wires the shared room
 * engine (@amalgative/sync-core) to SQLite persistence (@amalgative/storage) behind
 * the shared WebSocket host (@amalgative/ws-host), with Huddles, Plan Rooms,
 * the /admin console, and an optional Web PKI CORS relay.
 *
 * Env: see ./config.ts. Quick start:
 *   npm run self-hosted
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { createServer as createHttpsServer } from "node:https";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Entitlement } from "@amalgative/licensing";
import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { SqliteStore, LinkRateLimiter } from "@amalgative/storage";
import { LOGIN_HTML } from "./loginPage.ts";
import { createHuddleService, loadOrCreateHuddleSecret, type HuddleService } from "./huddles.ts";
import { createPlanroomService, type PlanroomService } from "./planrooms.ts";
import { createDraftSpaceService, type DraftSpaceService } from "./draftSpaces.ts";
import { startSweeper } from "./huddleSweeper.ts";
import { createMailer, mailStatusLine, parseMailSettings, TEST_MAIL, type Mailer } from "./mail.ts";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { attachWsHost, handleRemoteMcpRequest, type Authorizer } from "@amalgative/ws-host";
import { checkRoomCode } from "@amalgative/licensing";
import { DENY_ALL, resolveGrant, type ChatMessage, type Grant } from "@amalgative/protocol";
import { RoleSchema } from "@amalgative/protocol";
import {
  ArtifactContentTypeSchema,
  LinkCapabilitySchema,
  MAX_ARTIFACT_BYTES,
  PRODUCT_SCHEMA_VERSIONS,
  PublishedArtifactSchema,
  PublishedLinkSchema,
  huddleIdOfRoom,
  planroomIdOfRoom,
  draftSpaceIdOfRoom,
  WorkspacePermissionsSchema,
  artifactHeaders,
  hashSecret,
  linkVerdict,
  refusalMessage,
  refusalStatus,
  safeFilename,
} from "@amalgative/protocol";
import { loadConfig, type SelfHostedConfig } from "./config.ts";
import { createAuthService, type AuthHttpResult, type AuthService } from "./auth.ts";
import { createWebhookService, type WebhookService } from "./webhooks.ts";
import { checkLatestRelease, formatPrometheusMetrics, logLine, runScheduledBackup } from "./ops.ts";
import { resolveBootLicense, LicenseError, BUILD_POLICY, betaStatusLine } from "./license.ts";
import { PACKAGED, SERVER_VERSION } from "./build.ts";
import { prepareLaunch, launchBanner, lanAddresses, type LaunchPlan } from "./firstRun.ts";
import { createPkiRelayHandler, matchPkiRoute } from "./pkiRelay.ts";

const NAME = "amalgative-self-hosted";
/* ⚠ One source of truth: apps/self-hosted/package.json, via build.ts. */
const VERSION = SERVER_VERSION;

export interface ServerHandle {
  url: string;
  port: number;
  manager: RoomManager;
  /** Mint a join code for a room (used by the admin API + tests). */
  createRoomCode(roomId: string): string;
  close(): Promise<void>;
}

/** Build + start the server under Apache-2.0 (no license key required). */
export async function startSelfHostedServer(config: SelfHostedConfig): Promise<ServerHandle> {
  const logFmt = config.logFormat ?? "text";
  const entitlement = resolveBootLicense(config);
  logLine(logFmt, "info", NAME, `${VERSION} (Apache-2.0 open source)`);
  const beta = betaStatusLine(BUILD_POLICY);
  if (beta) logLine(logFmt, "info", NAME, beta.line);

  /* Huddle email (§A9.1). ⚠⚠ A bad setting REFUSES the boot rather than running with mail
     silently off: an admin who set AMED_SMTP_URL expects invites to go out. Every problem
     is reported at once, and no message carries the SMTP password — mail.ts guarantees
     that, and the boot log gets `mailStatusLine`, never the setting itself. */
  const mailSettings = parseMailSettings({ smtpUrl: config.smtpUrl, mailFrom: config.mailFrom, publicUrl: config.publicUrl });
  if (!mailSettings.ok) throw new Error(`email settings are invalid:\n  - ${mailSettings.errors.join("\n  - ")}`);
  logLine(logFmt, "info", NAME, mailStatusLine(mailSettings.config));
  const mailer = createMailer(mailSettings.config);
  const mailStatus = mailStatusLine(mailSettings.config);

  mkdirSync(config.dataDir, { recursive: true });
  const store = new SqliteStore(join(config.dataDir, "rooms.db"));
  const webhooks = createWebhookService({ store, dev: config.dev });
  const metrics = { httpRequestsTotal: 0 };
  const manager = new RoomManager(store, {
    ...DEFAULT_MANAGER_CONFIG,
    maxMembers: config.maxMembersPerRoom,
    /* ⚠ A Huddle's rooms never sweep a tombstone (§C3): a six-minute Wi-Fi drop would
       otherwise let a queued edit bring back a markup somebody deleted. They go whole,
       unsaved, when the Huddle is purged. */
    graceFor: (roomId) => (huddleIdOfRoom(roomId) || planroomIdOfRoom(roomId) ? Infinity : DEFAULT_MANAGER_CONFIG.tombstoneGraceMs),
  });

  // Huddles (docs/HUDDLE.md Part A). The secret is persisted in dataDir: tickets and
  // stored code lookups must survive a restart, or no existing Huddle could be joined.
  const secret = loadOrCreateHuddleSecret(config.dataDir);
  /* Filled below: the Huddle service tells the Plan Room when a round finishes (§64.4). */
  let planroomsRef: PlanroomService | null = null;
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
  /* The Plan Room (docs/PLANROOM.md). ⚠ The same secret FILE, but every Plan Room key is
     DERIVED from it for Plan Rooms alone — a Huddle ticket never opens a Plan Room. */
  const planrooms = createPlanroomService({
    store, secret, hostCode: config.hostCode ?? "", dataDir: config.dataDir, rooms: manager,
    links: { store, workspaceId: config.workspaceId }, publicUrl: mailSettings.config.publicUrl,
    huddles: { create: (raw, opts) => huddles.create(raw, opts) },
    mailer,
  });
  planroomsRef = planrooms;
  const draftSpaces = createDraftSpaceService({ store, secret, hostCode: config.hostCode ?? "", rooms: manager });
  /* Plan Room retention (docs/PLANROOM.md §6): hourly and at boot, beside Huddle's. */
  const stopPlanroomRetention = planrooms.startRetention();
  /* Retention (§A8): hourly and at boot, purge FINISHED Huddles past their date, and drop
     their live rooms from memory unsaved so a shutdown cannot write them back. */
  const stopSweeper = startSweeper(store, { rooms: manager });
  /* §A8's purge warning: at boot, then hourly. `unref`'d — a reminder must never be what
     keeps the process alive — and never rejects (a failed pass is retried next hour). */
  const warnPurges = (): void => void huddles.warnPurges().catch((e) => console.error(`[${NAME}] purge warnings failed: ${e instanceof Error ? e.message : String(e)}`));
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

  // Per-room join codes (in-memory); fall back to the server-wide code.
  const roomCodes = new Map<string, string>();
  const createRoomCode = (roomId: string): string => {
    const code = randomBytes(4).toString("hex"); // 8 hex chars
    roomCodes.set(roomId, code);
    return code;
  };

  const authorize: Authorizer = async (hello, ref) => {
    // Room-count cap (only new rooms count against it).
    if (config.maxRooms > 0 && !manager.has(ref.room) && manager.size() >= config.maxRooms) {
      return { ok: false, code: "room_full", message: "server at room capacity" };
    }
    /*
     * ⚠⚠⚠ A HUDDLE'S ROOMS ARE ADMITTED BY A HUDDLE TICKET AND NOTHING ELSE.
     *
     * This runs BEFORE the join-code check and returns for every room that claims a
     * Huddle's id. If it fell through instead, anyone holding the SERVER's join code
     * could open a Huddle's documents with no Huddle code, no password and no place on
     * its invite list — the Huddle's whole access model skipped. `huddle.e2e.test.ts`
     * asserts exactly that the server code is refused here.
     */
    const huddleVerdict = await huddles.admitToRoom(hello.token, ref.room);
    if (huddleVerdict) {
      return huddleVerdict.ok
        ? { ok: true, role: huddleVerdict.role, context: huddleVerdict.context }
        : { ok: false, code: "unauthorized", message: huddleVerdict.message };
    }

    /*
     * ⚠⚠⚠ A PLAN ROOM'S ROOMS ARE ADMITTED BY A PLAN ROOM TICKET AND NOTHING ELSE — the same
     * rule, for the same reason, as Huddle's above. Before this branch existed a
     * `doc:pr-…/…` room fell straight through to the server join code (docs/PLANROOM.md §1).
     * `planroom.e2e.test.ts` asserts the server code is refused here.
     */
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
    // Membership + role. In allowlist-only mode the identity must be a known
    // member; otherwise unknown identities join as editors (code-gated trust).
    const identity = hello.identity?.trim();
    const member = identity ? store.getMember(identity) : null;
    if (config.allowlistOnly && !member) {
      return { ok: false, code: "unauthorized", message: "not on the allowlist" };
    }
    /**
     * The SHEET grant — `amalgative_manage` D15(i), and the boundary decided with
     * it: **the members table gates ENTRY; the permission model decides what of a
     * sheet you see.** Nothing above this line changed, so the editor's doc rooms
     * behave exactly as they did — a doc room has no sheet surface, and an absent
     * grant is what it has always had.
     *
     * ⚠ **`resolveGrant` returning null is DENY_ALL, and that is the honest answer
     * for someone the workspace has not named.** It is not an error and must not
     * become one: an unresolved reader who is admitted and sees nothing is exactly
     * `AuthResult.grant`'s documented default.
     *
     * ⚠ **A caveat that must not be read past: `hello.identity` is CLIENT-DECLARED
     * here.** The room code and the allowlist are what stand behind it, so a sheet
     * grant on self-hosted is worth what those are worth — a client that can reach
     * the port and knows the code can name any identity and receive that person's
     * grant. This is the same class of hole the control plane closed for cloud on
     * 2026-07-30 by making ticket issuance server-to-server, and self-hosted has no
     * equivalent because it has no authentication at all. It is not made worse by
     * this code — an unauthenticated identity already chose the member ROLE above —
     * but a grant makes it look more like enforcement than it is.
     * ⚠ **Run `AMED_ALLOWLIST_ONLY=1` if that matters to you**: it at least confines
     * the choice to identities an admin has listed.
     */
    const grant = await sheetGrantFor(identity, ref.room);
    return { ok: true, role: member?.role ?? "editor", ...(grant ? { grant } : {}) };
  };

  /** This reader's grant over the one workspace this server is, or null for none. */
  async function sheetGrantFor(identity: string | undefined, roomId: string): Promise<Grant | null> {
    if (!identity) return null;
    const model = await store.loadPermissions(config.workspaceId);
    if (!model) return null;

    /**
     * §14.2's rows, resolved HERE — §10.2 puts this on the host precisely because it
     * means reading cell values, "work `sync-core` must not do".
     *
     * ⚠ **The room is loaded to answer it**, which is safe: `manager.get` is what
     * `ws-host` is about to call anyway, and it is cached. ⚠ A member never reaches
     * the filter at all — `resolveGrant` tries membership first — so an ordinary
     * join does no extra work beyond this lookup.
     *
     * ⚠ **No column types are passed, because this server has none** — a column is
     * structure and the server has never known a sheet's structure. The check is
     * split on purpose: this side enforces the OPS (which are in the model it
     * stores), and Manage enforces the column TYPES when somebody shares a view,
     * because only Manage knows that Finish is a date. `viewIsShareable` carries
     * what that costs.
     */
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
  /* ⚠ Its own limiter: a join storm must not exhaust published links' budget, or the reverse. */
  const huddleLimiter = new LinkRateLimiter();
  /* ⚠ And its own again for Plan Room joins — one kind of guessing must not spend another's budget. */
  const planroomLimiter = new LinkRateLimiter();
  const draftSpaceLimiter = new LinkRateLimiter();
  const pkiLimiter = new LinkRateLimiter();
  const authLimiter = new LinkRateLimiter();
  const adminFailLimiter = new LinkRateLimiter({ perWindow: 15, windowMs: 60_000 });
  const pkiRelayHandler = config.pkiRelay
    ? createPkiRelayHandler({
        origin: config.pkiRelayOrigin,
        timeoutMs: config.pkiRelayTimeoutMs,
        limiter: pkiLimiter,
      })
    : null;
  console.error(`[${NAME}] pki relay: ${pkiRelayHandler ? "on (/pki/{tsa,ocsp,crl,aia})" : "off"}`);
  const auth = createAuthService({
    config,
    store,
    secret,
    mailer,
    publicUrl: mailSettings.config.publicUrl,
    runtime,
    limiter: authLimiter,
  });
  console.error(`[${NAME}] auth: ${auth.statusLine()}`);
  const handler = (req: IncomingMessage, res: ServerResponse) =>
    handleHttp(req, res, { manager, config, createRoomCode, sheetGrantFor, entitlement, adminHtml, store, linkLimiter, huddles, huddleLimiter, planrooms, planroomLimiter, draftSpaces, draftSpaceLimiter, auth, webhooks, metrics, adminFailLimiter, mailer, mailStatus, startedAt, runtime, pkiRelayHandler });
  const httpServer: Server = useTls
    ? createHttpsServer({ cert: readFileSync(config.tlsCertPath!), key: readFileSync(config.tlsKeyPath!) }, handler)
    : createHttpServer(handler);
  /* ⚠ `writeGate` is what makes a LOCK or a FINISH reach connections that are already
     open — the handshake alone only decides who they are (docs/HUDDLE.md §A5, §A6). */
  attachWsHost(httpServer, {
    manager,
    authorize,
    /* A Plan Room room is decided by the Plan Room (a check-out's lock); every other room by
       Huddle's gate, which answers null for rooms that are not a Huddle's. */
    writeGate: async (room, kind, context) =>
      planroomIdOfRoom(room)
        ? planrooms.writeGate(room, kind, context)
        : draftSpaceIdOfRoom(room)
          ? draftSpaces.writeGate(room, kind)
          : huddles.writeGate(room, kind, context),
    writeGateNow: (room, kind) => huddles.writeGateNow(room, kind),
    /* ⚠ Pushes each person their OWN view of the Huddle as it changes (docs/HUDDLE.md §A10). */
    onJoin: (room, peer, context) => (planroomIdOfRoom(room) ? planrooms.onJoin(room, peer, context) : huddles.onJoin(room, peer, context)),
    /* §63.5's counts — markups applied, somebody moved. Huddle rooms only; the service
       ignores any other room by its context, and coalesces what it keeps. */
    onActivity: (room, clientId, kind, context) => {
      if (!planroomIdOfRoom(room)) huddles.onActivity(room, clientId, kind, context);
    },
  });

  await new Promise<void>((resolve) => httpServer.listen(config.port, config.host, resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : config.port;
  runtime.port = port;
  const scheme = useTls ? "wss" : "ws";
  const url = `${scheme}://${config.host}:${port}`;
  console.error(`[${NAME}] listening on ${url}  (${useTls ? "https" : "http"}://${config.host}:${port}/health)`);

  return {
    url,
    port,
    manager,
    createRoomCode,
    async close() {
      /* ⚠ Before the store closes: a connection closing during shutdown must not push a
         Huddle update that reads a closed database. */
      huddles.shutdown();
      planrooms.shutdown();
      clearInterval(warnTimer);
      if (backupTimer) clearInterval(backupTimer);
      /* ⚠ Await it: an in-flight sweep would otherwise purge against a closed database. */
      await stopSweeper();
      await stopPlanroomRetention();
      /* ⚠ Stop accepting/serving connections BEFORE shutting down rooms and closing SQLite,
         so disconnecting sockets / in-flight callbacks never read a closed database. */
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await manager.shutdown();
      await store.close();
    },
  };
}

interface HttpCtx {
  manager: RoomManager;
  config: SelfHostedConfig;
  createRoomCode: (roomId: string) => string;
  sheetGrantFor: (identity: string | undefined, roomId: string) => Promise<Grant | null>;
  entitlement: Entitlement;
  adminHtml: string;
  store: SqliteStore;
  /** §2.7's per-process backstop. ⚠ Per PROCESS — see `LinkRateLimiter`. */
  linkLimiter: LinkRateLimiter;
  huddles: HuddleService;
  mailer: Mailer;
  /** `mailStatusLine` — safe to show: it never carries the SMTP password. */
  mailStatus: string;
  /** Joins per source address. ⚠ Per PROCESS, like the link limiter. */
  huddleLimiter: LinkRateLimiter;
  planrooms: PlanroomService;
  /** Plan Room joins per source address — its own budget. */
  planroomLimiter: LinkRateLimiter;
  draftSpaces: DraftSpaceService;
  draftSpaceLimiter: LinkRateLimiter;
  auth: AuthService;
  webhooks: WebhookService;
  metrics: { httpRequestsTotal: number };
  adminFailLimiter: LinkRateLimiter;
  startedAt: number;
  runtime: { port: number; useTls: boolean };
  pkiRelayHandler: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>) | null;
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function dirBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) total += fileBytes(full);
    }
  }
  return total;
}

function isAdmin(req: IncomingMessage, ctx: HttpCtx): boolean {
  if (!ctx.config.adminToken) return false;
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const expected = createHash("sha256").update(`Bearer ${ctx.config.adminToken}`).digest();
  const provided = createHash("sha256").update(auth).digest();
  return timingSafeEqual(provided, expected);
}

function isWorkspaceManager(req: IncomingMessage, ctx: HttpCtx): boolean {
  if (isAdmin(req, ctx)) return true;
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  const raw = auth.slice(7).trim();
  if (!raw) return false;
  return !!ctx.store.findActiveScopedToken(hashSecret(raw), ctx.config.workspaceId, "workspace-owner");
}

const HTML_SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function handleHttp(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): void {
  ctx.metrics.httpRequestsTotal++;
  res.setHeader("x-content-type-options", "nosniff");
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;

  /**
   * ⚠⚠ **CORS on `/admin/*`, and NOWHERE ELSE.** Found by driving the real app at
   * a real server: Manage's web shell is a first-class surface (`plan.md` A1), so
   * publishing is a cross-origin `POST` carrying `Authorization`, which the browser
   * preflights — and an unanswered preflight is `Failed to fetch`, with no status
   * and nothing in any log. **Neither repo's suite could see it**: the tests here
   * call `fetch` from Node, where there is no origin and no preflight, and Manage's
   * inject a fake fetcher.
   *
   * ⚠ **`/p/<token>` deliberately gets NONE of this.** A reader NAVIGATES to a
   * published link, and navigation needs no CORS at all — while a permissive
   * `access-control-allow-origin` there would let any page in the world fetch a
   * published artifact's bytes cross-origin and read them, turning a link somebody
   * was sent into one every site they visit can harvest.
   *
   * ⚠ **No `access-control-allow-credentials`, ever.** The admin token is a bearer
   * credential a client supplies deliberately; there are no cookies, so a hostile
   * page cannot make an authenticated request on an admin's behalf. Turning
   * credentials on would make `*` illegal and, with an echoed origin, would hand
   * exactly that ability to any site the admin happens to have open.
   */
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
  }

  if (p === "/admin" || p.startsWith("/admin/") || p === "/workspace" || p.startsWith("/workspace/")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        /**
         * ⚠ **PUT is here because `/admin/permissions` uses it, and leaving it out
         * blocked the whole feature in the browser** — the preflight succeeded,
         * returned 204 with an origin, and named methods that did not include the
         * one being asked for, so the browser refused and the app saw `Failed to
         * fetch`. ⚠ **The CORS test passed over it**: it asserted the status and
         * the origin, which is exactly the "green for the wrong reason" this
         * codebase keeps finding. Assert the METHOD.
         */
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
    if (p.startsWith("/admin/")) {
      const managerAllowed = p === "/admin/permissions" || p === "/admin/links" || p === "/admin/links/revoke";
      const ok = isAdmin(req, ctx) || (managerAllowed && isWorkspaceManager(req, ctx));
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

  /*
   * ⚠ CORS on `/huddles` too — the second exception to "`/admin/*` and nowhere else",
   * made deliberately and for the same reason that one exists. Redline creates and joins
   * Huddles with `fetch` from its webview, a different origin from this server, so the
   * preflight must be answered or the app sees `Failed to fetch` with nothing in any log.
   * ⚠ No credentials: every secret travels in the JSON body, so `*` stays legal and no
   * other site gains anything by being allowed to ask.
   */
  if (p === "/huddles" || p.startsWith("/huddles/")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    /* ⚠⚠ Without this a cross-origin reader sees `etag` as NULL — and Redline's download
       check ("the bytes match the hash the server named") silently compares against
       nothing and passes. The header was sent all along; the webview was not shown it. */
    res.setHeader("access-control-expose-headers", "etag");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        /* ⚠ Every method a /huddles route uses. The /admin preflight once omitted PUT and
           blocked a whole feature in the browser while its test passed. */
        "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
        /* ⚠ `if-none-match` is not a CORS-safelisted header, so a preflight that omits it
           REFUSES the request outright: Redline's "skip a download I already have" and
           §63.10's match-a-copy-by-content both failed in the browser with no log. */
        "access-control-allow-headers": "authorization, content-type, if-none-match",
        "access-control-max-age": "600",
        "content-length": "0",
      });
      return void res.end();
    }
  }

  if (ctx.pkiRelayHandler && matchPkiRoute(p)) {
    void ctx.pkiRelayHandler(req, res, url).catch(() => {
      if (!res.headersSent) json(res, 500, { error: "internal" });
    });
    return;
  }

  /* ── the Plan Room (docs/PLANROOM.md) ───────────────────────────────────── */
  if (p === "/planrooms" || p.startsWith("/planrooms/")) return handlePlanroomHttp(req, res, url, ctx);
  if (p === "/admin/planrooms" || p.startsWith("/admin/planrooms/")) {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    /* ⚠ `/delete` is a POST, like `/admin/members/remove`: the /admin preflight names
       GET, POST, PUT — a DELETE method would need it widened, and would fail in the admin
       page's browser with no log if it were not. */
    const m = /^\/admin\/planrooms(?:\/(pr-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
    if (m && !m[1] && req.method === "GET") return void ctx.planrooms.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    if (m && m[1] && req.method === "POST") {
      const targetId = m[1];
      const run = m[2] === "rekey" ? ctx.planrooms.adminRekey(targetId) : ctx.planrooms.adminRemove(targetId);
      return void run
        .then((r) => {
          if (m[2] === "delete" && r.status < 300) {
            ctx.webhooks.emit({ actor: "admin", action: "planroom.deleted", target: targetId });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" }));
    }
    return json(res, 405, { error: "method not allowed" });
  }

  /* ── Draft Spaces ────────────────────────────────────────────────────────── */
  if (p === "/draft-spaces" || p.startsWith("/draft-spaces/")) return handleDraftSpaceHttp(req, res, url, ctx);
  if (p === "/admin/draft-spaces" || p.startsWith("/admin/draft-spaces/")) {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const m = /^\/admin\/draft-spaces(?:\/(dr-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
    if (m && !m[1] && req.method === "GET") return void ctx.draftSpaces.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    if (m && m[1] && req.method === "POST") {
      const targetId = m[1];
      const run = m[2] === "rekey" ? ctx.draftSpaces.adminRekey(targetId) : ctx.draftSpaces.adminRemove(targetId);
      return void run
        .then((r) => {
          if (m[2] === "delete" && r.status < 300) {
            ctx.webhooks.emit({ actor: "admin", action: "draftspace.deleted", target: targetId });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" }));
    }
    return json(res, 405, { error: "method not allowed" });
  }

  if (req.method === "POST" && p === "/huddles") {
    return readBody(req, res, (body) => {
      ctx.huddles
        .create(body, { admin: isAdmin(req, ctx) })
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "POST" && p === "/huddles/join") {
    /* ⚠ Rate-limited per source address BEFORE the body is read, so a flood of guesses
       costs this server a counter increment, not a scrypt each. */
    const who = `join:${req.socket.remoteAddress ?? "?"}`;
    if (!ctx.huddleLimiter.allow(who, Date.now())) return json(res, 429, { reason: "rate-limited" });
    return readBody(req, res, (body) => {
      ctx.huddles
        .join(body)
        .then((r) => json(res, r.status, r.body))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  /* ── Huddle chat (GET/POST /huddles/:id/chat) ───────────────────────────── */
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

  /* ── §63.14 presenter mode ─────────────────────────────────────────────── */
  const presenterRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(presenter|presenter\/at|follow)$/.exec(p);
  if (presenterRoute) {
    const [, huddleId, what] = presenterRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => {
      const run = what === "presenter" ? ctx.huddles.setPresenter({ huddleId, authorization, body })
        : what === "presenter/at" ? ctx.huddles.presenterAt({ huddleId, authorization, body })
        : ctx.huddles.follow({ huddleId, authorization, body });
      run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  /* ── Huddle documents (docs/HUDDLE.md §A6) ─────────────────────────────── */
  /* ── the invite list and the mode (§A3.1, §A4) ─────────────────────────── */
  const inviteRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(invites|invites\/remove|mode)$/.exec(p);
  if (inviteRoute) {
    const [, huddleId, what] = inviteRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    if (req.method === "GET" && what === "invites") {
      return void ctx.huddles.listInvites({ huddleId, authorization }).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    }
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => {
      const run = what === "invites" ? ctx.huddles.putInvite({ huddleId, authorization, body })
        : what === "invites/remove" ? ctx.huddles.removeInvite({ huddleId, authorization, body })
        : ctx.huddles.setMode({ huddleId, authorization, body });
      run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  /* ── a finished round's download links (§A9.2) ────────────────────────── */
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

  /* ── the state machine (§A5) and a round's artifacts (§A7) ──────────────── */
  const lifeRoute = /^\/huddles\/(h-[a-z2-7]{16})\/(finish|cancel|complete|reopen|delete|retention|verification)$/.exec(p);
  if (lifeRoute) {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    const [, huddleId, verb] = lifeRoute as unknown as [string, string, string];
    const authorization = req.headers.authorization;
    return readBody(req, res, (body) => {
      const h = ctx.huddles;
      const run =
        verb === "finish" ? h.finish({ huddleId, authorization })
        : verb === "cancel" ? h.cancel({ huddleId, authorization })
        : verb === "complete" ? h.complete({ huddleId, authorization, manifest: body })
        : verb === "reopen" ? h.reopen({ huddleId, authorization, body })
        : verb === "delete" ? h.remove({ huddleId, authorization })
        : verb === "verification" ? h.setVerification({ huddleId, authorization, body })
        : h.setRetention({ huddleId, authorization, body });
      run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    }, verb === "complete" ? MAX_MANIFEST_BODY : MAX_JSON_BODY);
  }
  const artifactRoute = /^\/huddles\/(h-[a-z2-7]{16})\/rounds\/([1-9][0-9]{0,5})\/artifacts\/([^/]{1,400})$/.exec(p);
  if (artifactRoute) {
    if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
    const [, huddleId, round, rawName] = artifactRoute as unknown as [string, string, string, string];
    let name: string;
    try { name = decodeURIComponent(rawName); } catch { return json(res, 400, { reason: "not an artifact name" }); }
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
      const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;
      return readPdfCapped(req, res, cap, (bytes, sha256) => {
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
            /* A ticket-gated file must not sit in a shared cache. */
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
          /* ⚠ The stored bytes, verbatim — never re-serialised: a round's archive is
             byte-identical for as long as it exists. */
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

  /* §A3.4: the admin finds a Huddle, and re-issues its host key when the host lost theirs.
     `/delete` is the host's delete for a Huddle whose host is gone (the admin page's). */
  const adminHuddle = /^\/admin\/huddles(?:\/(h-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
  if (adminHuddle) {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const [, huddleId, action] = adminHuddle as unknown as [string, string | undefined, string | undefined];
    if (!huddleId && req.method === "GET") return void ctx.huddles.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    if (huddleId && req.method === "POST") {
      const run = action === "rekey" ? ctx.huddles.adminRekey(huddleId) : ctx.huddles.adminRemove(huddleId);
      return void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    }
    return json(res, 405, { error: "method not allowed" });
  }

  if (p === "/admin/huddle-hosts" || p === "/admin/huddle-hosts/remove") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && p === "/admin/huddle-hosts") {
      /* ⚠ Identities and dates only — never a hash. */
      return void ctx.store.listHuddleHosts().then((hosts) =>
        /* `sharedHostCode` says only WHETHER `AMED_HOST_CODE` is set — never the code — so
           the admin page can say plainly who else may start a Huddle. */
        json(res, 200, { hosts: hosts.map((h) => ({ identity: h.identity, addedAt: h.addedAt, addedBy: h.addedBy })), sharedHostCode: !!ctx.config.hostCode }),
      );
    }
    if (req.method === "POST") {
      return readBody(req, res, (body) => {
        const identity = typeof (body as { identity?: unknown }).identity === "string" ? (body as { identity: string }).identity.trim() : "";
        if (!identity) return json(res, 400, { error: "identity required" });
        if (p === "/admin/huddle-hosts/remove") {
          return void ctx.store.removeHuddleHost(identity.toLowerCase()).then(() => json(res, 200, { ok: true }));
        }
        /* The personal code is in THIS response and nowhere else, ever. */
        return void ctx.huddles.addHost(identity, "admin").then((r) => json(res, 201, r));
      });
    }
  }

  /* ⚠⚠ The one mail path that takes an address straight from a request (§A9.1), so it is
     ADMIN ONLY and its content is fixed by mail.ts — never a relay for arbitrary text. */
  if (p === "/admin/mail" || p === "/admin/mail/test") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    if (req.method === "GET" && p === "/admin/mail") return json(res, 200, { enabled: ctx.mailer.enabled, status: ctx.mailStatus });
    if (req.method === "POST" && p === "/admin/mail/test") {
      return readBody(req, res, (body) => {
        const to = typeof (body as { to?: unknown }).to === "string" ? (body as { to: string }).to : "";
        void ctx.mailer.sendTest(to).then((r) => {
          /* ⚠ Says WHAT went WHERE, so the admin page can too: the address as the relay was
             given it, and the fixed subject. "ok" is the relay's acceptance, not delivery. */
          if (r.ok) return json(res, 200, { ok: true, to: to.trim().toLowerCase(), subject: TEST_MAIL.subject });
          const status = r.reason === "off" ? 503 : r.reason === "refused" ? 400 : 502;
          return json(res, status, { ok: false, reason: r.reason, error: r.error });
        }).catch(() => json(res, 500, { error: "internal" }));
      });
    }
    return json(res, 405, { error: "method not allowed" });
  }

  if (req.method === "GET" && p === "/health") return json(res, 200, { ok: true });

  if (req.method === "GET" && p === "/metrics") {
    if (!ctx.config.metricsEnabled) return json(res, 404, { error: "not found" });
    if (!ctx.config.metricsPublic && !isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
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
    return json(res, 200, {
      name: NAME,
      version: VERSION,
      build: PACKAGED ? { channel: PACKAGED.channel, releasedOn: PACKAGED.releasedOn } : null,
      rooms: ctx.manager.size(),
      license: "Apache-2.0",
      adminConfigured: !!ctx.config.adminToken,
      pkiRelay: { enabled: !!ctx.config.pkiRelay },
      auth: ctx.auth.publicConfig(),
      schemas: PRODUCT_SCHEMA_VERSIONS,
    });
  }

  // The admin console (single page) and optional self-service sign-in page.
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

  if (req.method === "GET" && p === "/admin/state") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const e = ctx.entitlement;
    const rooms = ctx.manager.describe();
    const clients = rooms.reduce((sum, r) => sum + r.members, 0);
    const scheme = ctx.runtime.useTls ? "https" : "http";
    const dbBase = join(ctx.config.dataDir, "rooms.db");
    const dbBytes = fileBytes(dbBase) + fileBytes(`${dbBase}-wal`) + fileBytes(`${dbBase}-shm`);
    const totalBytes = dirBytes(ctx.config.dataDir);
    const warnMb = ctx.config.storageWarnMb ?? 0;
    const storageWarning = warnMb > 0 && totalBytes >= warnMb * 1024 * 1024;
    return json(res, 200, {
      name: NAME,
      version: VERSION,
      adminEnabled: !!ctx.config.adminToken,
      allowlistOnly: ctx.config.allowlistOnly,
      startedAt: ctx.startedAt,
      uptimeMs: Math.max(0, Date.now() - ctx.startedAt),
      storage: { dataDir: ctx.config.dataDir, dbBytes, totalBytes, storageWarnMb: warnMb, storageWarning },
      urls: {
        publicUrl: ctx.config.publicUrl || null,
        local: `${scheme}://localhost:${ctx.runtime.port}`,
        lan: lanAddresses().map((ip) => `${scheme}://${ip}:${ctx.runtime.port}`),
      },
      clients,
      pkiRelay: {
        enabled: !!ctx.config.pkiRelay,
        origin: ctx.config.pkiRelayOrigin || "*",
        path: "/pki",
      },
      license: { spdx: "Apache-2.0", tier: e.tier, holder: e.holder ?? null, subject: e.subject, exp: null, seats: null },
      rooms,
      members: ctx.store.listMembers(),
    });
  }

  if (req.method === "POST" && p === "/admin/rooms") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const room = (body as { room?: string }).room;
      if (!room) return json(res, 400, { error: "room required" });
      return json(res, 201, { room, code: ctx.createRoomCode(room) });
    });
  }

  // Membership management (allowlist + roles).
  if (req.method === "POST" && p === "/admin/members") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const { id, role } = body as { id?: string; role?: string };
      const parsedRole = RoleSchema.safeParse(role);
      if (!id || !parsedRole.success) return json(res, 400, { error: "id + valid role required" });
      ctx.store.upsertMember(id.trim(), parsedRole.data);
      ctx.webhooks.emit({ actor: "admin", action: "member.updated", target: id.trim(), detail: `role=${parsedRole.data}` });
      return json(res, 200, { ok: true });
    });
  }
  if (req.method === "POST" && p === "/admin/members/remove") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const id = (body as { id?: string }).id;
      if (!id) return json(res, 400, { error: "id required" });
      ctx.store.removeMember(id);
      ctx.webhooks.emit({ actor: "admin", action: "member.updated", target: id, detail: "removed" });
      return json(res, 200, { ok: true });
    });
  }

  if (req.method === "POST" && p === "/admin/kick") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const { room, clientId } = body as { room?: string; clientId?: string };
      if (!room || !clientId) return json(res, 400, { error: "room + clientId required" });
      return json(res, 200, { ok: ctx.manager.kick(room, clientId) });
    });
  }

  /**
   * The permission model over the wire — `docs/hosting.md` §4a, the API that
   * clause has asked for since 2026-07-28.
   *
   * ⚠⚠ **What crosses this boundary is the RULES. The ANSWER never does.** That is
   * `../CLAUDE.md`'s fifth vendored coupling stated as a route: **Manage authors,
   * this repo resolves.** The refused design is not "the other option", it is a
   * category error — a client pushing resolved grants is a client deciding what
   * other people may see (Manage's invariant 6). ⚠ **So there must never be a
   * `GET /admin/permissions/grant?reader=…` here.** Resolution happens in
   * `authorize`, against the reader who actually connected, and a route that
   * answered it for an arbitrary name would be an enumeration oracle over exactly
   * the rows §14.2 exists to withhold.
   *
   * ⚠ **The model is replaced WHOLE**, matching `PermissionStore`'s documented
   * contract — a partial update needs a merge policy nobody has specified, and the
   * dangerous way to acquire one is by accident. ⚠ The consequence, stated because
   * it is real: two admins editing at once, last write wins, and the loser is not
   * told. There is no version on the stored model to make this detectable; adding
   * one is its own decision.
   */
  if (p === "/admin/permissions") {
    if (!isWorkspaceManager(req, ctx)) return json(res, 401, { error: "unauthorized" });

    if (req.method === "GET") {
      return void ctx.store
        .loadPermissions(ctx.config.workspaceId)
        .then((model) => json(res, 200, { workspaceId: ctx.config.workspaceId, model: model ?? null }))
        .catch(() => json(res, 500, { error: "could not read the permission model" }));
    }

    if (req.method === "PUT") {
      return readBody(req, res, (body) => {
        /**
         * ⚠ **The SERVER decides which workspace it is; the client does not get to
         * name it.** This server IS one workspace, and a body naming another would
         * either be stored under the wrong id or silently retargeted — so the id is
         * overwritten rather than validated. It is the same discipline that closed
         * `docs/hosting.md` §2.8: a client naming its own role was a client naming
         * its own price, and a client naming the workspace is a client choosing
         * whose rules it is writing.
         */
        const parsed = WorkspacePermissionsSchema.safeParse({
          ...(body as Record<string, unknown>),
          workspaceId: ctx.config.workspaceId,
        });
        if (!parsed.success) {
          return json(res, 400, { error: "bad permission model", detail: parsed.error.issues.slice(0, 4) });
        }
        return void ctx.store
          .savePermissions(parsed.data)
          .then(() =>
            json(res, 200, {
              workspaceId: parsed.data.workspaceId,
              // ⚠ Counts, never the model back. A write that echoes its input reads
              // as confirmation of something the server never looked at.
              assignments: parsed.data.assignments.length,
              groups: parsed.data.groups.length,
              dynamicViews: parsed.data.dynamicViews.length,
            }),
          )
          .catch(() => json(res, 500, { error: "could not save the permission model" }));
      });
    }
  }

  /* A finished Huddle's download link (§A9.2) — reachable with no account, like `/p/`.
     ⚠ Its OWN route and its own capability: a `/p/` token never serves here, and a
     download token never serves there (`linkVerdict` checks the capability). */
  if (p.startsWith("/d/") && req.method === "GET") return serveHuddleDownload(res, ctx, p.slice(3));

  /* A Plan Room share link (docs/PLANROOM.md §7) — reachable with no account, like `/p/` and
     `/d/`. ⚠ Its OWN route and capability (`shareFile`): no other token serves here, and a
     share token serves nowhere else. ⚠ No CORS: a reader navigates here. */
  if (p.startsWith("/s/") && (req.method === "GET" || req.method === "POST")) return serveShare(req, res, ctx, p.slice(3));

  // §14.3's published links — the one route on this server reachable with no
  // account at all. See `servePublishedLink` for what that costs and buys.
  if (p.startsWith("/p/") && (req.method === "GET" || req.method === "POST")) {
    return servePublishedLink(req, res, ctx, decodeURIComponent(p.slice(3)));
  }

  if (p === "/admin/links") {
    if (!isWorkspaceManager(req, ctx)) return json(res, 401, { error: "unauthorized" });
    if (req.method === "GET") {
      // ⚠ The listing never carries an artifact's bytes — §14.3 wants the link and
      // its access count, and the payload is megabytes per row.
      return void ctx.store.listLinks(ctx.config.workspaceId).then((links) =>
        json(res, 200, {
          links: links.map((l) => ({
            id: l.id,
            capability: l.capability,
            targetId: l.targetId,
            viewId: l.viewId ?? null,
            createdAt: l.createdAt,
            createdBy: l.createdBy,
            expiresAt: l.expiresAt ?? null,
            accessCount: l.accessCount,
            revokedAt: l.revokedAt ?? null,
            hasPassword: l.passwordHash !== undefined,
            noDownload: l.noDownload,
          })),
        }),
      );
    }
    if (req.method === "POST") return mintPublishedLink(req, res, ctx);
  }

  if (req.method === "POST" && p === "/admin/links/revoke") {
    if (!isWorkspaceManager(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const id = (body as { id?: string }).id;
      if (!id) return json(res, 400, { error: "id required" });
      // ⚠ **The bytes go with the revocation, and the row stays.** §14.3 lists
      // links, so the record survives; what does not survive is a copy of a
      // programme somebody has explicitly withdrawn, sitting in a store whose
      // purpose is to be readable without an account.
      const revTime = Date.now();
      void ctx.store
        .revokeLink(id, revTime)
        .then(() => ctx.store.revokeShare(id, revTime))
        .then(() => ctx.store.deleteArtifact(id))
        .then(() => {
          ctx.webhooks.emit({ actor: "admin", action: "link.revoked", target: id });
          json(res, 200, { ok: true });
        })
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "GET" && p === "/workspace/sheets") {
    if (!isWorkspaceManager(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, { workspaceId: ctx.config.workspaceId, sheets: ctx.store.listSheetRoomsSummary() });
  }

  if (req.method === "GET" && p === "/admin/owner-tokens") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, { tokens: ctx.store.listScopedTokens(ctx.config.workspaceId) });
  }

  if (req.method === "POST" && p === "/admin/owner-tokens") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const label = typeof (body as { label?: unknown }).label === "string" ? (body as { label: string }).label.trim() : "";
      if (!label || label.length > 120) return json(res, 400, { error: "label (1–120 chars) required" });
      const id = `own-${randomBytes(8).toString("hex")}`;
      const token = `amw_${randomBytes(24).toString("base64url")}`;
      ctx.store.createScopedToken({
        id,
        label,
        scope: "workspace-owner",
        workspaceId: ctx.config.workspaceId,
        tokenHash: hashSecret(token),
        createdAt: Date.now(),
        createdBy: "admin",
      });
      ctx.webhooks.emit({ actor: "admin", action: "owner_token.created", target: id, detail: label });
      return json(res, 201, { id, label, scope: "workspace-owner", workspaceId: ctx.config.workspaceId, token });
    });
  }

  if (req.method === "POST" && p === "/admin/owner-tokens/revoke") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const id = typeof (body as { id?: unknown }).id === "string" ? (body as { id: string }).id.trim() : "";
      if (!id) return json(res, 400, { error: "id required" });
      if (!ctx.store.revokeScopedToken(id, Date.now())) return json(res, 404, { error: "no such token" });
      ctx.webhooks.emit({ actor: "admin", action: "owner_token.revoked", target: id });
      return json(res, 200, { ok: true, id });
    });
  }

  if (req.method === "GET" && p === "/admin/auth/sessions") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, ctx.auth.adminListSessions());
  }

  if (req.method === "POST" && p === "/admin/auth/sessions/revoke") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const r = ctx.auth.adminRevokeSession(body);
      if (r.status < 300) {
        const b = body as { id?: string; identity?: string };
        ctx.webhooks.emit({ actor: "admin", action: "auth.session.revoked", target: b.id ?? b.identity ?? "session" });
      }
      return json(res, r.status, r.body);
    });
  }

  if (req.method === "GET" && p === "/admin/chat") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return void ctx.store
      .listChatRoomStats()
      .then((rooms) => json(res, 200, { rooms }))
      .catch(() => json(res, 500, { error: "internal" }));
  }

  if (req.method === "GET" && p === "/admin/chat/export") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const room = (url.searchParams.get("room") ?? "").trim();
    if (!room) return json(res, 400, { error: "room required" });
    return void exportRoomChat(ctx, room)
      .then((out) => json(res, 200, out))
      .catch(() => json(res, 500, { error: "internal" }));
  }

  if (req.method === "POST" && p === "/admin/chat/clear") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const room = typeof (body as { room?: unknown }).room === "string" ? (body as { room: string }).room.trim() : "";
      if (!room) return json(res, 400, { error: "room required" });
      void ctx.store
        .deleteRoomChat(room)
        .then(() => json(res, 200, { ok: true, room }))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "POST" && p === "/admin/backup") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const tmpPath = join(tmpdir(), `amed-backup-${randomBytes(8).toString("hex")}.sqlite`);
    try {
      ctx.store.backupTo(tmpPath);
      const buf = readFileSync(tmpPath);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19);
      res.writeHead(200, {
        "content-type": "application/x-sqlite3",
        "content-disposition": `attachment; filename="amalgative-backup-${stamp}.sqlite"`,
        "cache-control": "private, no-store",
        "content-length": String(buf.length),
      });
      res.end(buf);
      ctx.webhooks.emit({ actor: "admin", action: "backup.downloaded", target: `amalgative-backup-${stamp}.sqlite` });
    } catch {
      if (!res.headersSent) json(res, 500, { error: "backup failed" });
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore ENOENT */
      }
    }
    return;
  }

  if (req.method === "GET" && p === "/admin/audit") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const limitRaw = url.searchParams.get("limit");
    const beforeRaw = url.searchParams.get("beforeId");
    const action = (url.searchParams.get("action") ?? "").trim() || undefined;
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 100;
    const beforeId = beforeRaw && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
    return json(res, 200, { entries: ctx.webhooks.listAudit({ limit, action, beforeId }) });
  }

  if (req.method === "GET" && p === "/admin/webhooks") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, { webhooks: ctx.webhooks.listWebhooks() });
  }

  if (req.method === "POST" && p === "/admin/webhooks") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      void ctx.webhooks.createWebhook(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "POST" && p === "/admin/webhooks/delete") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      const r = ctx.webhooks.deleteWebhook(body);
      return json(res, r.status, r.body);
    });
  }

  if (req.method === "POST" && p === "/admin/webhooks/test") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return readBody(req, res, (body) => {
      void ctx.webhooks.sendTest(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
  }

  if (req.method === "GET" && p === "/admin/update-check") {
    if (!isAdmin(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return void checkLatestRelease(VERSION)
      .then((out) => json(res, out.ok ? 200 : 200, out))
      .catch(() => json(res, 200, { ok: false, currentVersion: VERSION, releaseUrl: "https://github.com/amalgative/Server/releases", error: "check failed" }));
  }

  if (req.method === "POST" && p === "/mcp") {
    const authHdr = req.headers.authorization;
    const bearer = typeof authHdr === "string" && /^Bearer\s+(.+)$/i.test(authHdr) ? /^Bearer\s+(.+)$/i.exec(authHdr)![1]!.trim() : "";
    let identity: string | null = null;
    if (isAdmin(req, ctx)) {
      const rawIdentity = req.headers["x-amalgative-identity"];
      identity = typeof rawIdentity === "string" && rawIdentity.trim().length > 0 ? rawIdentity.trim() : "admin";
    } else if (bearer.startsWith("ams_")) {
      const sv = ctx.auth.verifySession(bearer);
      if (sv.kind !== "valid") return json(res, 401, { error: "unauthorized" });
      if (ctx.config.allowlistOnly && !ctx.store.getMember(sv.session.identity)) {
        return json(res, 403, { error: "not on the allowlist" });
      }
      // Vouched identity comes strictly from the signed-in session, never x-amalgative-identity.
      identity = sv.session.identity;
    } else {
      return json(res, 401, { error: "unauthorized" });
    }
    const callerIdentity = identity;
    return readBody(req, res, (body) => {
      void handleRemoteMcpRequest({
        body,
        manager: ctx.manager,
        resolveCaller: async (roomId) => {
          if (!roomId) return { identity: callerIdentity, grant: DENY_ALL };
          const grant = (await ctx.sheetGrantFor(callerIdentity, roomId)) ?? DENY_ALL;
          return { identity: callerIdentity, grant };
        },
      })
        .then((out) => json(res, out.status, out.body))
        .catch(() => json(res, 500, { error: "mcp handler failed" }));
    });
  }

  json(res, 404, { error: "not found" });
}

function sendAuthResult(res: ServerResponse, r: AuthHttpResult): void {
  if (r.redirect) {
    res.writeHead(r.status || 302, { location: r.redirect, ...(r.headers ?? {}) });
    res.end();
    return;
  }
  if (r.html !== undefined) {
    const buf = Buffer.from(r.html, "utf8");
    res.writeHead(r.status, {
      "content-type": "text/html; charset=utf-8",
      "content-length": String(buf.length),
      ...(r.headers ?? {}),
    });
    res.end(buf);
    return;
  }
  const buf = Buffer.from(JSON.stringify(r.body ?? {}), "utf8");
  res.writeHead(r.status, {
    "content-type": "application/json",
    "content-length": String(buf.length),
    ...(r.headers ?? {}),
  });
  res.end(buf);
}

function handleAuthHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
  const p = url.pathname;
  const ip = req.socket.remoteAddress ?? "?";
  const accept = req.headers.accept ?? "";
  const acceptHtml = !accept.includes("application/json") || accept.includes("text/html");

  if (req.method === "GET" && p === "/auth/config") {
    return json(res, 200, ctx.auth.publicConfig());
  }
  if (req.method === "POST" && p === "/auth/email/start") {
    return readBody(req, res, (body) => {
      void ctx.auth
        .startEmail({ body, ip })
        .then((r) => sendAuthResult(res, r))
        .catch(() => json(res, 500, { error: "internal" }));
    });
  }
  if (req.method === "POST" && p === "/auth/email/verify") {
    return readBody(req, res, (body) => {
      sendAuthResult(res, ctx.auth.verifyEmail({ body, ip }));
    });
  }
  if (req.method === "GET" && p === "/auth/email/magic") {
    const token = url.searchParams.get("token") ?? "";
    return sendAuthResult(res, ctx.auth.consumeMagic({ token, acceptHtml, ip }));
  }
  if (req.method === "GET" && p === "/auth/oidc/start") {
    return void ctx.auth
      .startOidc({
        redirect: url.searchParams.get("redirect"),
        format: url.searchParams.get("format"),
      })
      .then((r) => sendAuthResult(res, r))
      .catch(() => json(res, 500, { error: "internal" }));
  }
  if (req.method === "GET" && p === "/auth/oidc/callback") {
    return void ctx.auth
      .callbackOidc({
        code: url.searchParams.get("code"),
        state: url.searchParams.get("state"),
        error: url.searchParams.get("error"),
        acceptHtml,
      })
      .then((r) => sendAuthResult(res, r))
      .catch(() => json(res, 500, { error: "internal" }));
  }
  if (req.method === "GET" && p === "/auth/session") {
    return sendAuthResult(res, ctx.auth.getSession(req.headers.authorization));
  }
  if (req.method === "POST" && p === "/auth/logout") {
    return sendAuthResult(res, ctx.auth.logout(req.headers.authorization));
  }
  return json(res, 404, { error: "not found" });
}

async function exportRoomChat(
  ctx: HttpCtx,
  room: string,
): Promise<{ room: string; messages: ChatMessage[]; truncated: boolean }> {
  const EXPORT_CAP = 5000;
  const messages: ChatMessage[] = [];
  let before: number | undefined;
  let truncated = false;
  for (;;) {
    const page = await ctx.store.listChatMessages(room, { before, limit: 200 });
    if (page.messages.length === 0) break;
    messages.unshift(...page.messages);
    if (messages.length > EXPORT_CAP) {
      messages.splice(0, messages.length - EXPORT_CAP);
      truncated = true;
      break;
    }
    if (messages.length === EXPORT_CAP) {
      truncated = page.hasMore;
      break;
    }
    if (!page.hasMore) break;
    const oldestAt = page.messages[0]!.at;
    if (before !== undefined && oldestAt >= before) break;
    before = oldestAt;
  }
  return { room, messages, truncated };
}

// ── the Plan Room's HTTP surface (docs/PLANROOM.md) ─────────────────────────

/**
 * Every `/planrooms` route. ⚠ CORS here is the THIRD deliberate exception to "`/admin/*`
 * and nowhere else", for `/huddles`' reason: Redline's webview is another origin. No
 * credentials — every secret is a bearer header or a JSON body — so `*` stays legal.
 * ⚠ `/s/<token>` (a share link) gets NONE of it, `/p/`'s reasoning: see `serveShare`.
 */
function handlePlanroomHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
  const p = url.pathname;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  /* ⚠ Without it a cross-origin reader sees `etag` as null and a hash check compares against
     nothing — and which version a download WAS is in its own header. */
  res.setHeader("access-control-expose-headers", "etag, x-planroom-version");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      /* ⚠ EVERY method a /planrooms route uses — a preflight that omits one blocks that route
         in the browser with no log (the /admin PUT lesson). `planroom.e2e.test.ts` asserts it. */
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, if-none-match",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    return void res.end();
  }
  const pr = ctx.planrooms;
  const authorization = req.headers.authorization;
  const send = (run: Promise<{ status: number; body: unknown }>) => void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
  const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;

  if (p === "/planrooms") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => send(pr.create(body, { admin: isAdmin(req, ctx) })));
  }
  if (p === "/planrooms/join") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    /* ⚠ Rate-limited BEFORE the body is read: a flood of guesses costs a counter, not a scrypt each. */
    if (!ctx.planroomLimiter.allow(`join:${req.socket.remoteAddress ?? "?"}`, Date.now())) return json(res, 429, { reason: "rate-limited" });
    return readBody(req, res, (body) => send(pr.join(body)));
  }

  const m = /^\/planrooms\/(pr-[a-z2-7]{16})(\/.*)?$/.exec(p);
  if (!m) return json(res, 404, { error: "not found" });
  const planroomId = m[1]!;
  const rest = m[2] ?? "";

  if (rest === "" && req.method === "GET") return send(pr.summary({ planroomId, authorization }));

  const post = (fn: (body: unknown) => Promise<{ status: number; body: unknown }>) =>
    req.method === "POST" ? readBody(req, res, (body) => send(fn(body))) : json(res, 405, { error: "method not allowed" });

  switch (rest) {
    case "/folders": return post((body) => pr.folderOp({ planroomId, authorization, body, op: "create" }));
    case "/folders/move": return post((body) => pr.folderOp({ planroomId, authorization, body, op: "move" }));
    case "/folders/delete": return post((body) => pr.folderOp({ planroomId, authorization, body, op: "delete" }));
    case "/invites":
      if (req.method === "GET") return send(pr.listInvites({ planroomId, authorization }));
      return post((body) => pr.putInvite({ planroomId, authorization, body }));
    case "/invites/remove": return post((body) => pr.removeInvite({ planroomId, authorization, body }));
    case "/mode": return post((body) => pr.setMode({ planroomId, authorization, body }));
    case "/settings": return post((body) => pr.settings({ planroomId, authorization, body }));
    case "/delete": return post(() => pr.remove({ planroomId, authorization }));
    case "/events":
      return req.method === "GET" ? send(pr.events({ planroomId, authorization })) : json(res, 405, { error: "method not allowed" });
    case "/chat": {
      if (req.method === "GET") {
        const beforeRaw = url.searchParams.get("before");
        const limitRaw = url.searchParams.get("limit");
        const before = beforeRaw !== null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
        const limit = limitRaw !== null && /^\d+$/.test(limitRaw) ? Number(limitRaw) : undefined;
        return send(pr.listChat({ planroomId, authorization, before, limit }));
      }
      if (req.method === "POST") return readBody(req, res, (body) => send(pr.postChat({ planroomId, authorization, body })));
      return json(res, 405, { error: "method not allowed" });
    }
    case "/shares":
      if (req.method === "GET") return send(pr.listShares({ planroomId, authorization }));
      return post((body) => pr.createShare({ planroomId, authorization, body }));
    case "/shares/revoke": return post((body) => pr.revokeShare({ planroomId, authorization, body }));
    /* §64.4: a Huddle over chosen versions. ⚠ The Authorization header here is the Plan Room
       ticket, so the admin token cannot ride with it: a host code (shared, or a personal one
       the admin issues — to themselves, if need be) is the server's say-so on this route. */
    case "/huddles": return post((body) => pr.startHuddle({ planroomId, authorization, body }));
    case "/markup-sets/attach": return post(() => pr.reattach({ planroomId, authorization }));
    case "/files": {
      /* A new file: the PDF is the raw body, streamed, capped and hashed as it arrives. */
      if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
      const q = url.searchParams;
      return readPdfCapped(req, res, cap, (bytes, sha256) =>
        send(pr.addFile({ planroomId, folder: q.get("folder"), name: q.get("name"), claimedSha256: q.get("sha256"), note: q.get("note"), bytes, sha256, authorization })));
    }
  }

  const ms = /^\/markup-sets\/(ms-[a-z2-7]{12})(\/delete)?$/.exec(rest);
  if (ms) {
    const setId = ms[1]!;
    if (ms[2]) return post(() => pr.removeMarkupSet({ planroomId, setId, authorization }));
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    return void pr.getMarkupSet({ planroomId, setId, authorization }).then((r) => {
      if (!r.json) return json(res, r.status, r.body);
      /* ⚠ Verbatim: the round's frozen snapshot, never re-serialised. */
      res.writeHead(200, { "content-type": "application/json", "content-length": String(r.json.length), "cache-control": "private, no-store" });
      res.end(Buffer.from(r.json));
    }).catch(() => json(res, 500, { error: "internal" }));
  }

  const f = /^\/files\/(f-[a-z2-7]{12})(\/[a-z-]+)$/.exec(rest);
  if (f) {
    const fileId = f[1]!;
    switch (f[2]) {
      case "/pdf": {
        if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
        const inm = req.headers["if-none-match"];
        return void pr
          .getPdf({ planroomId, fileId, version: url.searchParams.get("version"), authorization, ifNoneMatch: typeof inm === "string" ? inm : undefined })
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
              "x-planroom-version": String(r.version),
              /* A ticket-gated file must not sit in a shared cache. */
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            });
            res.end(Buffer.from(r.pdf));
          })
          .catch(() => json(res, 500, { error: "internal" }));
      }
      case "/versions":
        return req.method === "GET" ? send(pr.versions({ planroomId, fileId, authorization })) : json(res, 405, { error: "method not allowed" });
      case "/update": return post((body) => pr.patchFile({ planroomId, fileId, authorization, body }));
      case "/delete": return post(() => pr.deleteFile({ planroomId, fileId, authorization }));
      case "/checkout": return post((body) => pr.checkout({ planroomId, fileId, authorization, body }));
      case "/undo-checkout": return post(() => pr.undoCheckout({ planroomId, fileId, authorization }));
      case "/break-checkout": return post((body) => pr.breakCheckout({ planroomId, fileId, authorization, body }));
      case "/checkin": {
        /* New bytes from the holder — streamed, capped, hashed, exactly like an upload. */
        if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
        const q = url.searchParams;
        return readPdfCapped(req, res, cap, (bytes, sha256) =>
          void pr
            .checkin({ planroomId, fileId, claimedSha256: q.get("sha256"), note: q.get("note"), bytes, sha256, authorization })
            .then((r) => {
              if (r.status < 300) ctx.webhooks.emit({ actor: "planroom", action: "planroom.checkin", target: `${planroomId}/${fileId}` });
              json(res, r.status, r.body);
            })
            .catch(() => json(res, 500, { error: "internal" })));
      }
    }
  }
  return json(res, 404, { error: "not found" });
}

function handleDraftSpaceHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
  const p = url.pathname;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  res.setHeader("access-control-expose-headers", "etag");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, if-none-match",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    return void res.end();
  }
  const ds = ctx.draftSpaces;
  const authorization = req.headers.authorization;
  const send = (run: Promise<{ status: number; body: unknown }>) =>
    void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
  const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;

  if (p === "/draft-spaces") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) =>
      void ds
        .create(body, { admin: isAdmin(req, ctx) })
        .then((r) => {
          if (r.status === 201) {
            const b = r.body as { spaceId?: string };
            ctx.webhooks.emit({ actor: "draftspace", action: "draftspace.created", target: b.spaceId ?? "draft-space" });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" })),
    );
  }
  if (p === "/draft-spaces/join") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!ctx.draftSpaceLimiter.allow(`join:${req.socket.remoteAddress ?? "?"}`, Date.now())) {
      return json(res, 429, { reason: "rate-limited" });
    }
    return readBody(req, res, (body) => send(ds.join(body)));
  }

  const m = /^\/draft-spaces\/(dr-[a-z2-7]{16})(\/.*)?$/.exec(p);
  if (!m) return json(res, 404, { error: "not found" });
  const spaceId = m[1]!;
  const rest = m[2] ?? "";

  if (rest === "" && req.method === "GET") return send(ds.summary({ spaceId, authorization }));

  const post = (fn: (body: unknown) => Promise<{ status: number; body: unknown }>) =>
    req.method === "POST" ? readBody(req, res, (body) => send(fn(body))) : json(res, 405, { error: "method not allowed" });

  switch (rest) {
    case "/drawings":
      return post((body) => ds.createDrawing({ spaceId, authorization, body }));
    case "/invites":
      if (req.method === "GET") return send(ds.listInvites({ spaceId, authorization }));
      return post((body) => ds.putInvite({ spaceId, authorization, body }));
    case "/invites/remove":
      return post((body) => ds.removeInvite({ spaceId, authorization, body }));
    case "/delete":
      return post(async () => {
        const r = await ds.remove({ spaceId, authorization });
        if (r.status < 300) ctx.webhooks.emit({ actor: "draftspace", action: "draftspace.deleted", target: spaceId });
        return r;
      });
    case "/assets": {
      if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
      const q = url.searchParams;
      return readPdfCapped(req, res, cap, (bytes, sha256) =>
        send(
          ds.putAsset({
            spaceId,
            name: q.get("name"),
            claimedSha256: q.get("sha256"),
            contentType: q.get("contentType") ?? (typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : null),
            bytes,
            sha256,
            authorization,
          }),
        ),
      );
    }
  }

  const cp = /^\/drawings\/(dwg-[a-z2-7]{12})\/checkpoint$/.exec(rest);
  if (cp) {
    const drawingId = cp[1]!;
    if (req.method === "GET") {
      const branch = url.searchParams.get("branch")?.trim() || "main";
      return send(ds.getCheckpoint({ spaceId, drawingId, branch, authorization }));
    }
    if (req.method === "PUT") {
      return readBody(req, res, (body) => send(ds.putCheckpoint({ spaceId, drawingId, authorization, body })));
    }
    return json(res, 405, { error: "method not allowed" });
  }

  const ast = /^\/assets\/(ast-[a-z2-7]{12})$/.exec(rest);
  if (ast) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    const assetId = ast[1]!;
    const inm = req.headers["if-none-match"];
    return void ds
      .getAsset({ spaceId, assetId, authorization, ifNoneMatch: typeof inm === "string" ? inm : undefined })
      .then((r) => {
        if (r.status === 304) {
          res.writeHead(304, { etag: r.etag! });
          return void res.end();
        }
        if (!r.bytes) return json(res, r.status, r.body);
        res.writeHead(200, {
          "content-type": r.contentType ?? "application/octet-stream",
          "content-length": String(r.bytes.length),
          etag: r.etag!,
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(Buffer.from(r.bytes));
      })
      .catch(() => json(res, 500, { error: "internal" }));
  }

  return json(res, 404, { error: "not found" });
}

// ── §A9.2 Huddle download links ─────────────────────────────────────────────

/** The content type a download is served with — by extension, and never sniffed. */
function downloadContentType(name: string): string {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "pdf") return "application/pdf";
  if (ext === "csv") return "text/csv; charset=utf-8";
  return "application/octet-stream";
}

function serveHuddleDownload(res: ServerResponse, ctx: HttpCtx, rawToken: string): void {
  let token: string;
  try { token = decodeURIComponent(rawToken); } catch { return endHtml(res, 404, page(refusalMessage("unknown"))); }
  /* ⚠ Rate-limited BEFORE the lookup and on the token HASH — `servePublishedLink`'s rule. */
  if (!ctx.linkLimiter.allow(hashSecret(token), Date.now())) {
    res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "60" });
    return void res.end(page("Too many attempts. Try again in a minute."));
  }
  void ctx.huddles.resolveDownload(token).then((r) => {
    if (!r.ok) return endHtml(res, refusalStatus(r.reason), page(refusalMessage(r.reason)));
    /* The name passed `HuddleArtifactNameSchema` — no quote, slash or control character —
       and the UTF-8 form covers a client that reads only `filename*`. */
    res.writeHead(200, {
      "content-type": downloadContentType(r.name),
      "content-length": String(r.bytes.length),
      "content-disposition": `attachment; filename="${r.name}"; filename*=UTF-8''${encodeURIComponent(r.name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      /* ⚠ The token is in this URL. */
      "referrer-policy": "no-referrer",
    });
    res.end(Buffer.from(r.bytes));
  }).catch(() => endHtml(res, 500, page("Something went wrong.")));
}

// ── Plan Room share links (docs/PLANROOM.md §7) ─────────────────────────────

function serveShare(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx, rawToken: string): void {
  let token: string;
  try { token = decodeURIComponent(rawToken); } catch { return endHtml(res, 404, page(refusalMessage("unknown"))); }
  /* ⚠ Rate-limited BEFORE the lookup and on the token HASH — an unknown token must count too,
     and each password attempt costs a scrypt. */
  if (!ctx.linkLimiter.allow(hashSecret(token), Date.now())) {
    res.writeHead(429, { "content-type": "text/html; charset=utf-8", "retry-after": "60" });
    return void res.end(page("Too many attempts. Try again in a minute."));
  }
  const answer = (password: string | undefined): void => {
    void ctx.planrooms.resolveShare(token, password).then((r) => {
      if (!r.ok) {
        const needsPassword = r.reason === "password-required" || r.reason === "password-wrong";
        return endHtml(res, refusalStatus(r.reason), needsPassword ? passwordPage(refusalMessage(r.reason)) : page(refusalMessage(r.reason)));
      }
      res.writeHead(200, {
        "content-type": "application/pdf",
        "content-length": String(r.bytes.length),
        "x-content-type-options": "nosniff",
        /* ⚠ A PDF may carry script; sandboxed, it has no origin to act with. */
        "content-security-policy": "sandbox; default-src 'none'",
        /* ⚠ The token is in this URL. */
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
        /* ⚠ `inline` for no-download is a REQUEST, not a lock (§63.9): what a browser shows, a
           person can save. The name went through `safeFilename` — no quote, no CR/LF. */
        "content-disposition": `${r.noDownload ? "inline" : "attachment"}; filename="${safeFilename(r.name, "application/pdf")}"`,
      });
      res.end(Buffer.from(r.bytes));
    }).catch(() => endHtml(res, 500, page("Something went wrong.")));
  };
  if (req.method === "GET") return answer(undefined);
  readRaw(req, res, 4096, (raw) => answer(new URLSearchParams(raw).get("password") ?? undefined));
}

// ── §14.3 published links ───────────────────────────────────────────────────

/**
 * Mint a link and store the export it serves, in one request.
 *
 * ⚠ **One request rather than create-then-upload, deliberately.** A link that
 * exists with nothing behind it is a live URL that 404s, and the window between
 * the two calls is exactly when somebody clicks the thing they were just sent.
 *
 * ⚠ **Admin-gated, because self-hosted has no other authentication** — the same
 * limit `authorize` carries for `hello.identity`. `createdBy` is therefore a
 * DECLARED name, useful for the listing and worth nothing as proof. On cloud,
 * where the control plane authenticates, it can become the real one.
 */
function mintPublishedLink(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): void {
  // Base64 costs a third on top of the bytes; the slack covers the JSON around it.
  readRaw(req, res, Math.ceil(MAX_ARTIFACT_BYTES * 1.4) + 64 * 1024, (raw) => {
    let body: Record<string, unknown>;
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return json(res, 400, { error: "bad json" });
    }

    const parsed = MintRequestSchema.safeParse(body);
    if (!parsed.success) {
      return json(res, 400, { error: "bad mint request", detail: parsed.error.issues.slice(0, 4) });
    }
    const mint = parsed.data;

    const bytes = Buffer.from(mint.bytesBase64, "base64");
    if (bytes.byteLength === 0) return json(res, 400, { error: "empty artifact" });
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) return json(res, 413, { error: "artifact too large" });

    // ⚠ The TOKEN is generated here and returned exactly once. Nothing stores it.
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const id = `lnk_${randomBytes(8).toString("hex")}`;
    const link = PublishedLinkSchema.parse({
      id,
      workspaceId: ctx.config.workspaceId,
      tokenHash: hashSecret(token),
      capability: mint.capability,
      targetId: mint.targetId,
      ...(mint.viewId ? { viewId: mint.viewId } : {}),
      ...(mint.expiresAt ? { expiresAt: mint.expiresAt } : {}),
      // ⚠ Hashed here, never stored: a published link's password is a password.
      ...(mint.password ? { passwordHash: hashSecret(mint.password) } : {}),
      noDownload: mint.noDownload ?? false,
      createdAt: now,
      createdBy: mint.createdBy,
    });

    const meta = PublishedArtifactSchema.parse({
      linkId: id,
      contentType: mint.contentType,
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      renderedAt: mint.renderedAt ?? now,
      ...(mint.filename ? { filename: mint.filename } : {}),
    });

    // ⚠ Artifact FIRST: if the second write fails, an orphan artifact is invisible
    // (nothing can reach it without a link) where an orphan link is a live 404.
    void ctx.store
      .putArtifact(meta, bytes)
      .then(() => ctx.store.saveLink(link))
      .then(() => json(res, 201, { id, token, path: `/p/${token}`, renderedAt: meta.renderedAt }))
      .catch(() => json(res, 500, { error: "could not publish" }));
  });
}

/**
 * Serve one published link — the anonymous surface, and the whole reason
 * `docs/hosting.md` §2.7 calls this the largest new attack surface in the family.
 *
 * ⚠ **The order of the checks is the design**, and it matches the token core's:
 * rate limit, then look up, then `linkVerdict` (which answers revocation and
 * expiry BEFORE the password so a dead link is never an oracle), then the
 * artifact. Nothing about the sheet is consulted at any point — there is no row,
 * no cell and no narrowing decision on this path, because what is served is a
 * frozen export and not the programme.
 */
function servePublishedLink(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx, token: string): void {
  if (!token) return endHtml(res, 404, page(refusalMessage("unknown")));

  /**
   * ⚠ **Rate-limited BEFORE the lookup, and counted on the token HASH.** Counting
   * the resolved link would leave an unknown token with nothing to count against,
   * which is an unmetered guessing surface — the exact one this limiter exists for.
   */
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
        // ⚠ The form is served for BOTH password reasons and says the same thing a
        // `refusalMessage` says; the two are distinguishable to the reader, who can
        // act on them, and to nobody counting status codes, who cannot.
        return endHtml(res, status, needsPassword ? passwordPage(refusalMessage(verdict.reason)) : page(refusalMessage(verdict.reason)));
      }

      const artifact = await ctx.store.getArtifact(verdict.link.id);
      // ⚠ A link whose artifact is missing or corrupt reads as the SAME dead link a
      // revoked one does. "There is nothing here" is all a reader can act on, and
      // the distinction would say the link was real.
      if (!artifact) return endHtml(res, 404, page(refusalMessage("unknown")));

      // ⚠ Counted only on a SUCCESSFUL serve — §14.3's list is what an admin reads
      // to decide whether a link is still wanted, and refusals in that number would
      // make a link somebody is guessing at look like a link somebody is reading.
      await ctx.store.recordAccess(verdict.link.id, now);
      res.writeHead(200, artifactHeaders(verdict.link, artifact.meta));
      res.end(Buffer.from(artifact.bytes));
    });
  };

  if (req.method === "GET") return withPassword(undefined);

  // The password form posts back to the same URL. Small cap: this body is a form.
  readRaw(req, res, 4096, (raw) => {
    const password = new URLSearchParams(raw).get("password") ?? undefined;
    withPassword(password);
  });
}

/**
 * The mint request. ⚠ **`.strict()`, so an unknown field is a refusal** rather
 * than something silently ignored — a client that thinks it set an expiry must not
 * be told the link was published without one.
 */
const MintRequestSchema = z
  .object({
    capability: LinkCapabilitySchema.default("viewSheet"),
    targetId: z.string().min(1),
    viewId: z.string().min(1).optional(),
    expiresAt: z.number().int().positive().optional(),
    password: z.string().min(1).optional(),
    noDownload: z.boolean().optional(),
    createdBy: z.string().min(1),
    contentType: ArtifactContentTypeSchema,
    filename: z.string().max(200).optional(),
    renderedAt: z.number().int().nonnegative().optional(),
    bytesBase64: z.string().min(1),
  })
  .strict();

/**
 * ⚠ **Nothing a reader supplies is ever put in these pages.** The token is in the
 * URL and the form posts back to it with an empty `action`, so it is never
 * reflected into HTML at all — which is a stronger position than escaping it
 * correctly, because it cannot be got wrong later.
 */
function page(message: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amalgative</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#14161a;color:#e6e8ec}
main{max-width:32rem;padding:2rem;text-align:center}input{font:inherit;padding:.6rem .8rem;border-radius:6px;border:1px solid #3a3f47;background:#1c1f25;color:inherit;width:100%;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;margin-top:.75rem;border-radius:6px;border:0;background:#00a2ff;color:#04121c;cursor:pointer}</style>
<main><p>${message}</p></main>`;
}

function passwordPage(message: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amalgative</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#14161a;color:#e6e8ec}
main{max-width:22rem;padding:2rem}input{font:inherit;padding:.6rem .8rem;border-radius:6px;border:1px solid #3a3f47;background:#1c1f25;color:inherit;width:100%;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;margin-top:.75rem;border-radius:6px;border:0;background:#00a2ff;color:#04121c;cursor:pointer}</style>
<main><p>${message}</p><form method="post" action=""><input type="password" name="password" autofocus autocomplete="current-password" aria-label="Password">
<button type="submit">Open</button></form></main>`;
}

function endHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    // ⚠ The token is in the URL of this very page.
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(html);
}

/**
 * ⚠ **Every body is CAPPED**, and this is not merely tidiness now that one route
 * on this server is reachable without any account at all. An uncapped reader
 * accumulates whatever a client streams into process memory, so an anonymous POST
 * to `/p/<token>` — a password form, whose honest size is a few dozen bytes —
 * could take the server down without ever presenting a valid token. The cap is a
 * parameter because the mint route legitimately carries megabytes and the password
 * form legitimately carries almost nothing.
 */
function readRaw(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
  cb: (raw: string) => void,
): void {
  let raw = "";
  let size = 0;
  let over = false;
  req.on("data", (c: Buffer) => {
    if (over) return;
    size += c.byteLength;
    if (size > maxBytes) {
      over = true;
      json(res, 413, { error: "body too large" });
      req.destroy();
      return;
    }
    raw += c;
  });
  req.on("end", () => {
    if (!over) cb(raw);
  });
}

/** The largest a JSON admin body may be. Mint bodies are handled separately. */
const MAX_JSON_BODY = 256 * 1024;
/** A finish's manifest: up to 2,000 artifacts (a 1,000-sheet set, annotated + flattened). */
const MAX_MANIFEST_BODY = 1024 * 1024;

/**
 * Stream a PDF upload to a temporary file, hashing as it arrives and enforcing `cap`
 * without holding incoming chunks in RAM.
 */
function readPdfCapped(req: IncomingMessage, res: ServerResponse, cap: number, cb: (bytes: Uint8Array, sha256: string) => void): void {
  const tooLarge = () => {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ reason: `larger than this server accepts (${Math.round(cap / 1048576)} MB)` }));
    req.removeAllListeners("data");
    req.on("data", () => {});
    req.resume();
    setTimeout(() => req.destroy(), 2000).unref();
  };
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > cap) return tooLarge();

  const tmpPath = join(tmpdir(), `amed-upload-${randomBytes(8).toString("hex")}.pdf`);
  const ws = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
  const hash = createHash("sha256");
  let total = 0;
  let refused = false;
  let failed = false;
  let ended = false;
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore ENOENT */
    }
  };

  ws.on("drain", () => {
    if (!refused && !failed) req.resume();
  });

  ws.on("error", () => {
    if (refused || failed) return;
    failed = true;
    cleanup();
    req.destroy();
    if (!res.headersSent) json(res, 500, { error: "upload failed" });
  });

  req.on("data", (c: Buffer) => {
    if (refused || failed) return;
    total += c.length;
    if (total > cap) {
      refused = true;
      ws.destroy();
      cleanup();
      return tooLarge();
    }
    hash.update(c);
    if (!ws.write(c)) req.pause();
  });

  req.on("end", () => {
    ended = true;
    if (refused || failed) return;
    ws.end(() => {
      if (refused || failed) return cleanup();
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(tmpPath));
      } catch {
        cleanup();
        if (!res.headersSent) json(res, 500, { error: "upload failed" });
        return;
      } finally {
        cleanup();
      }
      cb(bytes, hash.digest("hex"));
    });
  });

  req.on("close", () => {
    if (!req.complete && !ended && !refused && !failed) {
      failed = true;
      ws.destroy();
      cleanup();
    }
  });

  req.on("error", () => {
    if (!refused && !failed) {
      failed = true;
      ws.destroy();
      cleanup();
      if (!res.headersSent) json(res, 400, { error: "upload interrupted" });
    }
  });
}

function readBody(req: IncomingMessage, res: ServerResponse, cb: (body: unknown) => void, cap = MAX_JSON_BODY): void {
  readRaw(req, res, cap, (raw) => {
    try {
      cb(raw ? JSON.parse(raw) : {});
    } catch {
      json(res, 400, { error: "bad json" });
    }
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

// ── Run directly ────────────────────────────────────────────────────────────
/**
 * ⚠⚠ **`fileURLToPath`, never `` `file://${process.argv[1]}` ``.** `import.meta.url`
 * is a URL and is percent-ENCODED; `process.argv[1]` is a plain filesystem path and
 * is not. For a checkout at `~/Dev/Amalgative Server/` the two read
 * `…/Amalgative%20Server/…` and `…/Amalgative Server/…`, the comparison is FALSE,
 * and this module decides it was imported when it was in fact run.
 *
 * ⛔ **The failure is silent and the exit code is 0.** Nothing starts, nothing
 * listens, nothing is logged, and `npm run self-hosted` returns success having
 * served nothing — so a client that cannot connect looks like a client bug. Any
 * space ANYWHERE above this repo does it, which makes it a property of where the
 * checkout SITS: green on `~/dev/servers`, dead on `~/Dev/Amalgative Server`.
 *
 * ⚠ Same family as `noNulBytes.test.ts`'s `.pathname` fix (`f4fd548`) — a file URL
 * decoded by string surgery instead of by `fileURLToPath`. There were THREE identical
 * copies of this line, one per app under `apps/`; `entrypointGuard.test.ts`
 * now EXECUTES each of them from a directory whose name contains a space.
 */
/*
 * ⚠⚠ BOTH SIDES THROUGH realpathSync (2026-09-23). Node resolves `import.meta.url` to the
 * REAL path while `process.argv[1]` stays as typed, so a server started through ANY
 * symlink — macOS's own /var -> /private/var, a symlinked checkout, a linked `~/Dev` —
 * compared two different strings for one file and exited 0 having served nothing.
 * Measured: false through /var/folders AND through an ordinary symlinked directory on
 * this Mac. packages/protocol/test/entrypointGuard.test.ts had been reporting exactly
 * this on every Mac; it was read as environmental noise.
 */
const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) {
  void runFromCommandLine();
}

/**
 * The command-line run. A source checkout is configured by its environment, as it
 * always was. A PACKAGED build (the zip, the Docker image) first finds or creates its
 * `server.env` and pins its data directory to the package (`firstRun.ts`), then
 * prints where to connect once it is actually listening.
 */
async function runFromCommandLine(): Promise<void> {
  let plan: LaunchPlan | null = null;
  try {
    if (PACKAGED) {
      plan = prepareLaunch({ build: PACKAGED, bundleDir: dirname(fileURLToPath(import.meta.url)), env: process.env });
    }
    const config = loadConfig(plan ? plan.env : process.env);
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
      /* Ctrl+C / `docker stop`: close cleanly so the rooms are saved. */
      let closing = false;
      const stop = (): void => {
        if (closing) return;
        closing = true;
        handle.close().then(() => process.exit(0), () => process.exit(1));
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    }
  } catch (e) {
    if (e instanceof LicenseError) {
      console.error(`\n[${NAME}] ${PACKAGED ? "" : "LICENSE ERROR: "}${e.message}\n${e.hint}\n`);
    } else {
      console.error(e);
    }
    process.exit(1);
  }
}
