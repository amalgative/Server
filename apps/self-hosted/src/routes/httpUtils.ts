/**
 * Shared HTTP context, body parsers, readiness checks, and redacted diagnostics
 * builder for the self-hosted server routes.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { Entitlement } from "@amalgative/licensing";
import { hashSecret, type ChatMessage, type Grant } from "@amalgative/protocol";
import type { BlobStore, LinkRateLimiter, SqliteStore } from "@amalgative/storage";
import type { RoomManager } from "@amalgative/sync-core";
import type { AuthService } from "../auth.ts";
import { SERVER_VERSION } from "../build.ts";
import type { SelfHostedConfig } from "../config.ts";
import type { DraftSpaceService } from "../draftSpaces.ts";
import type { HuddleService } from "../huddles.ts";
import type { AdminEventBus, LogBuffer } from "../liveEvents.ts";
import type { Mailer } from "../mail.ts";
import type { MailAutoReplyService } from "../mailAutoReply.ts";
import type { PlanroomService } from "../planrooms.ts";
import type { ServiceKey, ServiceRegistry } from "../services.ts";
import type { UploadService } from "../uploads.ts";
import type { WebhookService } from "../webhooks.ts";

export const NAME = "amalgative-self-hosted";
/* One source of truth: apps/self-hosted/package.json, via build.ts. */
export const VERSION = SERVER_VERSION;

export const MAX_JSON_BODY = 256 * 1024;
export const MAX_MANIFEST_BODY = 1024 * 1024;

export interface HttpCtx {
  manager: RoomManager;
  config: SelfHostedConfig;
  createRoomCode: (roomId: string) => string;
  sheetGrantFor: (identity: string | undefined, roomId: string) => Promise<Grant | null>;
  entitlement: Entitlement;
  adminHtml: string;
  store: SqliteStore;
  linkLimiter: LinkRateLimiter;
  huddles: HuddleService;
  mailer: Mailer;
  mailStatus: string;
  huddleLimiter: LinkRateLimiter;
  planrooms: PlanroomService;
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
  extraCapabilities?: Record<string, unknown>;
  handleExtraHttp?: ((req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> | boolean) | null;
  extraDirectoryMembers?: () => Promise<Array<{ id: string; role: string; handle?: string | null }>>;
  extraCalendarEvents?: () => Promise<Array<{ uid: string; summary: string; description?: string; date: string; endDate?: string; categories?: string }>>;
  recordBlobStore?: BlobStore;
  checkStorageQuota?: (incomingBytes: number) => Promise<string | null> | string | null;
  logBuffer?: LogBuffer;
  adminEvents?: AdminEventBus;
  uploads?: UploadService;
  mailAutoReply?: MailAutoReplyService;
  mailAutoReplyDisabled?: boolean;
  services: ServiceRegistry;
}

export const HTML_SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

export function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

export function dirBytes(dir: string): number {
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

export interface AdminAccess {
  kind: "root" | "ops" | "readonly";
  actor: string;
  tokenId?: string;
  label?: string;
}

export function isAdmin(req: IncomingMessage, ctx: HttpCtx): boolean {
  if (!ctx.config.adminToken) return false;
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const expected = createHash("sha256").update(`Bearer ${ctx.config.adminToken}`).digest();
  const provided = createHash("sha256").update(auth).digest();
  return timingSafeEqual(provided, expected);
}

export function resolveAdminAccess(req: IncomingMessage, ctx: HttpCtx): AdminAccess | null {
  if (isAdmin(req, ctx)) return { kind: "root", actor: "admin" };
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
  const raw = auth.slice(7).trim();
  if (!raw) return null;
  const tokenHash = hashSecret(raw);
  const ops = ctx.store.findActiveScopedToken(tokenHash, ctx.config.workspaceId, "admin-ops");
  if (ops) return { kind: "ops", actor: `admin:${ops.label}`, tokenId: ops.id, label: ops.label };
  const ro = ctx.store.findActiveScopedToken(tokenHash, ctx.config.workspaceId, "admin-readonly");
  if (ro) return { kind: "readonly", actor: `readonly:${ro.label}`, tokenId: ro.id, label: ro.label };
  return null;
}

export function requireAdminRead(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): AdminAccess | null {
  const access = resolveAdminAccess(req, ctx);
  if (!access) {
    json(res, 401, { error: "unauthorized" });
    return null;
  }
  return access;
}

export function requireAdminWrite(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): AdminAccess | null {
  const access = requireAdminRead(req, res, ctx);
  if (!access) return null;
  if (access.kind === "readonly") {
    json(res, 403, { error: "forbidden: read-only admin token" });
    return null;
  }
  return access;
}

export function requireRootAdmin(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): AdminAccess | null {
  const access = requireAdminRead(req, res, ctx);
  if (!access) return null;
  if (access.kind !== "root") {
    json(res, 403, { error: "forbidden: root AMED_ADMIN_TOKEN required" });
    return null;
  }
  return access;
}

export function isAdminOperator(req: IncomingMessage, ctx: HttpCtx): boolean {
  const access = resolveAdminAccess(req, ctx);
  return access !== null && access.kind !== "readonly";
}

export function isWorkspaceManager(req: IncomingMessage, ctx: HttpCtx): boolean {
  const access = resolveAdminAccess(req, ctx);
  if (access && access.kind !== "readonly") return true;
  const auth = req.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  const raw = auth.slice(7).trim();
  if (!raw) return false;
  return !!ctx.store.findActiveScopedToken(hashSecret(raw), ctx.config.workspaceId, "workspace-owner");
}

export function downloadContentType(name: string): string {
  const ext = name.toLowerCase().split(".").pop();
  if (ext === "pdf") return "application/pdf";
  if (ext === "csv") return "text/csv; charset=utf-8";
  return "application/octet-stream";
}

export function page(message: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amalgative</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#14161a;color:#e6e8ec}
main{max-width:32rem;padding:2rem;text-align:center}input{font:inherit;padding:.6rem .8rem;border-radius:6px;border:1px solid #3a3f47;background:#1c1f25;color:inherit;width:100%;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;margin-top:.75rem;border-radius:6px;border:0;background:#00a2ff;color:#04121c;cursor:pointer}</style>
<main><p>${message}</p></main>`;
}

export function passwordPage(message: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amalgative</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#14161a;color:#e6e8ec}
main{max-width:22rem;padding:2rem}input{font:inherit;padding:.6rem .8rem;border-radius:6px;border:1px solid #3a3f47;background:#1c1f25;color:inherit;width:100%;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;margin-top:.75rem;border-radius:6px;border:0;background:#00a2ff;color:#04121c;cursor:pointer}</style>
<main><p>${message}</p><form method="post" action=""><input type="password" name="password" autofocus autocomplete="current-password" aria-label="Password">
<button type="submit">Open</button></form></main>`;
}

export function endHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(html);
}

export function readRaw(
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

export function readPdfCapped(req: IncomingMessage, res: ServerResponse, cap: number, cb: (bytes: Uint8Array, sha256: string) => void): void {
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

export function readBody(req: IncomingMessage, res: ServerResponse, cb: (body: unknown) => void, cap = MAX_JSON_BODY): void {
  readRaw(req, res, cap, (raw) => {
    try {
      cb(raw ? JSON.parse(raw) : {});
    } catch {
      json(res, 400, { error: "bad json" });
    }
  });
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

export function serviceDisabled(res: ServerResponse, service: ServiceKey): void {
  json(res, 503, { error: "service disabled", service });
}

export async function exportRoomChat(
  ctx: HttpCtx,
  room: string,
): Promise<{ room: string; messages: ChatMessage[]; truncated: boolean }> {
  const EXPORT_CAP = 5000;
  const messages: ChatMessage[] = [];
  let before: number | undefined;
  let truncated = false;
  for (;;) {
    const pageData = await ctx.store.listChatMessages(room, { before, limit: 200 });
    if (pageData.messages.length === 0) break;
    messages.unshift(...pageData.messages);
    if (messages.length > EXPORT_CAP) {
      messages.splice(0, messages.length - EXPORT_CAP);
      truncated = true;
      break;
    }
    if (messages.length === EXPORT_CAP) {
      truncated = pageData.hasMore;
      break;
    }
    if (!pageData.hasMore) break;
    const oldestAt = pageData.messages[0]!.at;
    if (before !== undefined && oldestAt >= before) break;
    before = oldestAt;
  }
  return { room, messages, truncated };
}

export interface ReadinessItem {
  id: string;
  label: string;
  status: "ok" | "warn" | "info";
  detail: string;
}

function backupStats(dataDir: string): { backupCount: number; latestBackupAt: number | null } {
  const dir = join(dataDir, "backups");
  try {
    const files = readdirSync(dir)
      .filter((n) => n.endsWith(".sqlite"))
      .map((n) => statSync(join(dir, n)).mtimeMs)
      .sort((a, b) => b - a);
    return { backupCount: files.length, latestBackupAt: files[0] ?? null };
  } catch {
    return { backupCount: 0, latestBackupAt: null };
  }
}

export function buildReadinessChecks(ctx: HttpCtx, totalBytes: number): ReadinessItem[] {
  const items: ReadinessItem[] = [];
  const pub = ctx.config.publicUrl ?? "";
  const isHttpsPub = pub.startsWith("https://");
  if (ctx.runtime.useTls || isHttpsPub) {
    items.push({
      id: "tls",
      label: "Transport security",
      status: "ok",
      detail: ctx.runtime.useTls ? "Native TLS enabled (wss:// / https://)." : `Public URL uses HTTPS (${pub}).`,
    });
  } else {
    items.push({
      id: "tls",
      label: "Transport security",
      status: "warn",
      detail: pub
        ? "Public URL is plain http://; terminate TLS via Caddy/Nginx/Tailscale or set AMED_TLS_CERT + AMED_TLS_KEY for internet exposure."
        : "Serving plain HTTP/WS (suitable for localhost/LAN/Tailscale). Terminate TLS before exposing publicly.",
    });
  }

  const tokLen = ctx.config.adminToken.length;
  items.push({
    id: "admin-token",
    label: "Admin token",
    status: tokLen >= 16 ? "ok" : "warn",
    detail: tokLen >= 16 ? `Configured (${tokLen} chars).` : `Short admin token (${tokLen} chars); use >= 16 random characters.`,
  });

  const authCfg = ctx.auth.publicConfig();
  items.push({
    id: "identity",
    label: "Identity / Sign-in",
    status: authCfg.mode === "off" ? "info" : "ok",
    detail:
      authCfg.mode === "off"
        ? "LAN join-code mode (AMED_AUTH_MODE=off)."
        : `Mode ${authCfg.mode} (Email OTP: ${authCfg.emailEnabled ? "on" : "off"}, OIDC: ${authCfg.oidcEnabled ? "on" : "off"}).`,
  });

  items.push({
    id: "email",
    label: "Outbound email",
    status: ctx.mailer.enabled ? "ok" : "info",
    detail: ctx.mailer.enabled ? "Configured and ready." : "Off (invites use manual link/code sharing).",
  });

  const backups = backupStats(ctx.config.dataDir);
  const autoHours = ctx.config.backupIntervalHours ?? 0;
  items.push({
    id: "backups",
    label: "SQLite backups",
    status: autoHours > 0 ? "ok" : backups.backupCount > 0 ? "info" : "warn",
    detail:
      autoHours > 0
        ? `Automatic backups every ${autoHours}h (keep ${ctx.config.backupKeep ?? 7}); ${backups.backupCount} file(s) in data/backups.`
        : backups.backupCount > 0
          ? `Manual backups (${backups.backupCount} file(s) found); set AMED_BACKUP_INTERVAL_HOURS for automatic rotation.`
          : "No automatic backups configured (set AMED_BACKUP_INTERVAL_HOURS or run npm run doctor -- backup).",
  });

  const warnMb = ctx.config.storageWarnMb ?? 0;
  const overWarn = warnMb > 0 && totalBytes >= warnMb * 1024 * 1024;
  items.push({
    id: "storage",
    label: "Storage footprint",
    status: overWarn ? "warn" : "ok",
    detail: overWarn
      ? `Data directory exceeded ${warnMb} MiB threshold.`
      : warnMb > 0
        ? `Within ${warnMb} MiB threshold.`
        : "Monitoring active (no cap set).",
  });

  return items;
}

export function computeStorageBytes(
  dataDir: string,
  blobDir?: string,
): { dbBytes: number; blobDirBytes: number; totalBytes: number } {
  const dbBase = join(dataDir, "rooms.db");
  const dbBytes = fileBytes(dbBase) + fileBytes(`${dbBase}-wal`) + fileBytes(`${dbBase}-shm`);
  const dataBytes = dirBytes(dataDir);
  if (!blobDir) {
    return { dbBytes, blobDirBytes: 0, totalBytes: dataBytes };
  }
  const blobDirBytes = dirBytes(blobDir);
  const rel = relative(resolve(dataDir), resolve(blobDir));
  const nestedInDataDir = rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !rel.startsWith("\\"));
  return {
    dbBytes,
    blobDirBytes,
    totalBytes: nestedInDataDir ? dataBytes : dataBytes + blobDirBytes,
  };
}

export function storageQuotaExceeded(ctx: HttpCtx, incomingBytes: number): string | null {
  const capMb = ctx.config.maxStorageMb ?? 0;
  if (capMb <= 0) return null;
  const capBytes = capMb * 1024 * 1024;
  const { totalBytes } = computeStorageBytes(ctx.config.dataDir, ctx.config.blobDir);
  if (totalBytes + Math.max(0, incomingBytes) > capBytes) {
    return `server storage quota exceeded (${capMb} MB cap)`;
  }
  return null;
}

export async function buildDiagnosticsBundle(ctx: HttpCtx): Promise<Record<string, unknown>> {
  const now = Date.now();
  const rooms = ctx.manager.describe();
  const clients = rooms.reduce((sum, r) => sum + r.members, 0);
  const { dbBytes, blobDirBytes, totalBytes } = computeStorageBytes(ctx.config.dataDir, ctx.config.blobDir);
  const backups = backupStats(ctx.config.dataDir);
  const integrity = ctx.store.quickIntegrityCheck();
  const readiness = buildReadinessChecks(ctx, totalBytes);
  const bs = ctx.store.blobStats();
  const recTotals = ctx.store.recordTotals();
  const huddlesRes = await ctx.huddles.adminList();
  const planroomsRes = await ctx.planrooms.adminList();
  const draftSpacesRes = await ctx.draftSpaces.adminList();
  const authInfo = ctx.auth.adminListSessions();

  return {
    generatedAt: new Date(now).toISOString(),
    version: VERSION,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    uptimeSeconds: Math.max(0, Math.floor((now - ctx.startedAt) / 1000)),
    integrity,
    readiness,
    storage: {
      dbBytes,
      blobDir: ctx.config.blobDir ?? null,
      blobDirBytes,
      blobStats: bs,
      record: recTotals,
      totalBytes,
      backupCount: backups.backupCount,
      latestBackupAt: backups.latestBackupAt ? new Date(backups.latestBackupAt).toISOString() : null,
      storageWarnMb: ctx.config.storageWarnMb ?? 0,
    },
    counts: {
      activeRooms: rooms.length,
      connectedClients: clients,
      huddles: Array.isArray((huddlesRes.body as { huddles?: unknown[] })?.huddles)
        ? (huddlesRes.body as { huddles: unknown[] }).huddles.length
        : 0,
      planrooms: Array.isArray((planroomsRes.body as { planrooms?: unknown[] })?.planrooms)
        ? (planroomsRes.body as { planrooms: unknown[] }).planrooms.length
        : 0,
      draftSpaces: Array.isArray((draftSpacesRes.body as { draftSpaces?: unknown[] })?.draftSpaces)
        ? (draftSpacesRes.body as { draftSpaces: unknown[] }).draftSpaces.length
        : 0,
      members: ctx.store.listMembers().length,
      webhooks: ctx.webhooks.listWebhooks().length,
      activeSessions: authInfo.sessions.filter((s) => !s.revokedAt && s.expiresAt > now).length,
    },
    config: {
      host: ctx.config.host,
      port: ctx.runtime.port,
      tls: ctx.runtime.useTls,
      publicUrl: ctx.config.publicUrl || null,
      allowlistOnly: ctx.config.allowlistOnly,
      joinCodeSet: !!ctx.config.joinCode,
      hostCodeSet: !!ctx.config.hostCode,
      maxRooms: ctx.config.maxRooms,
      maxMembersPerRoom: ctx.config.maxMembersPerRoom,
      maxPdfMb: ctx.config.maxPdfMb ?? 250,
      pkiRelay: !!ctx.config.pkiRelay,
      metricsEnabled: !!ctx.config.metricsEnabled,
      backupIntervalHours: ctx.config.backupIntervalHours ?? 0,
      backupKeep: ctx.config.backupKeep ?? 7,
      auditRetentionDays: ctx.config.auditRetentionDays ?? 90,
      auth: authInfo.config,
      mailEnabled: ctx.mailer.enabled,
    },
    recentAudit: ctx.webhooks.listAudit({ limit: 50 }),
  };
}
