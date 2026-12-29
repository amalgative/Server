/**
 * `/admin/*` HTTP API routes, including readiness status and redacted diagnostics download.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseEnv } from "node:util";
import {
  ArtifactContentTypeSchema,
  LinkCapabilitySchema,
  MAX_ARTIFACT_BYTES,
  PublishedArtifactSchema,
  PublishedLinkSchema,
  RoleSchema,
  WorkspacePermissionsSchema,
  hashSecret,
} from "@amalgative/protocol";
import { z } from "zod";
import { lanAddresses } from "../firstRun.ts";
import { TEST_MAIL } from "../mail.ts";
import { checkLatestRelease } from "../ops.ts";
import { isServiceKey, SERVICE_KEYS } from "../services.ts";
import {
  buildDiagnosticsBundle,
  buildReadinessChecks,
  computeStorageBytes,
  exportRoomChat,
  isWorkspaceManager,
  json,
  NAME,
  readBody,
  readRaw,
  requireAdminRead,
  requireAdminWrite,
  requireRootAdmin,
  VERSION,
  type HttpCtx,
} from "./httpUtils.ts";

const BACKUP_FILE_RE = /^[a-zA-Z0-9._-]+\.sqlite$/;

const EDITABLE_SETTING_KEYS = [
  "AMED_PUBLIC_URL",
  "AMED_PKI_RELAY",
  "AMED_PKI_RELAY_ORIGIN",
  "AMED_AUTH_MODE",
  "AMED_AUTH_EMAIL",
  "AMED_AUTH_ALLOWED_DOMAINS",
  "AMED_ALLOWLIST_ONLY",
  "AMED_BACKUP_INTERVAL_HOURS",
  "AMED_BACKUP_KEEP",
  "AMED_STORAGE_WARN_MB",
  "AMED_MAX_STORAGE_MB",
  "AMED_MDNS",
  "AMED_BLOB_DIR",
  "AMED_MAIL_FROM",
] as const;

const WRITE_ONLY_SETTING_KEYS = ["AMED_SMTP_URL"] as const;

function upsertEnvText(existing: string, updates: Record<string, string>): string {
  let out = existing;
  for (const [key, val] of Object.entries(updates)) {
    const line = `${key}=${val}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    if (re.test(out)) {
      out = out.replace(re, line);
    } else {
      out = `${out.replace(/\n?$/, "\n")}${line}\n`;
    }
  }
  return out;
}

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

function mintPublishedLink(req: IncomingMessage, res: ServerResponse, ctx: HttpCtx): void {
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

    void ctx.store
      .putArtifact(meta, bytes)
      .then(() => ctx.store.saveLink(link))
      .then(() => json(res, 201, { id, token, path: `/p/${token}`, renderedAt: meta.renderedAt }))
      .catch(() => json(res, 500, { error: "could not publish" }));
  });
}

export function handleAdminHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): boolean {
  const p = url.pathname;
  if (!p.startsWith("/admin/")) return false;

  if (p === "/admin/planrooms" || p.startsWith("/admin/planrooms/")) {
    const access = req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const m = /^\/admin\/planrooms(?:\/(pr-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
    if (m && !m[1] && req.method === "GET") {
      void ctx.planrooms.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    if (m && m[1] && req.method === "POST") {
      const targetId = m[1];
      const run = m[2] === "rekey" ? ctx.planrooms.adminRekey(targetId) : ctx.planrooms.adminRemove(targetId);
      void run
        .then((r) => {
          if (m[2] === "delete" && r.status < 300) {
            ctx.webhooks.emit({ actor: access.actor, action: "planroom.deleted", target: targetId });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  if (p === "/admin/draft-spaces" || p.startsWith("/admin/draft-spaces/")) {
    const access = req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const m = /^\/admin\/draft-spaces(?:\/(dr-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
    if (m && !m[1] && req.method === "GET") {
      void ctx.draftSpaces.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    if (m && m[1] && req.method === "POST") {
      const targetId = m[1];
      const run = m[2] === "rekey" ? ctx.draftSpaces.adminRekey(targetId) : ctx.draftSpaces.adminRemove(targetId);
      void run
        .then((r) => {
          if (m[2] === "delete" && r.status < 300) {
            ctx.webhooks.emit({ actor: access.actor, action: "draftspace.deleted", target: targetId });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  if (p === "/admin/uploads" && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    json(res, 200, { uploads: ctx.uploads?.listActive() ?? [] });
    return true;
  }
  const adminUploadDel = /^\/admin\/uploads\/([^/]+)$/.exec(p);
  if (adminUploadDel && req.method === "DELETE") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const id = decodeURIComponent(adminUploadDel[1]!);
    if (!ctx.uploads?.abort(id)) {
      json(res, 404, { error: "upload not found" });
      return true;
    }
    ctx.store.appendAudit({ at: Date.now(), actor: access.actor, action: "upload.aborted", target: id, detail: "aborted by admin" });
    ctx.webhooks.emit({ actor: access.actor, action: "upload.aborted", target: id });
    json(res, 200, { ok: true });
    return true;
  }

  if (p === "/admin/mail-shares" && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    json(res, 200, { shares: ctx.uploads?.listMailShares() ?? [] });
    return true;
  }
  const adminMailShareDel = /^\/admin\/mail-shares\/([^/]+)$/.exec(p);
  if (adminMailShareDel && req.method === "DELETE") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const id = decodeURIComponent(adminMailShareDel[1]!);
    if (!ctx.uploads?.revokeMailShare(id)) {
      json(res, 404, { error: "mail share not found" });
      return true;
    }
    ctx.store.appendAudit({ at: Date.now(), actor: access.actor, action: "mailshare.revoked", target: id, detail: "revoked by admin" });
    ctx.webhooks.emit({ actor: access.actor, action: "mailshare.revoked", target: id });
    json(res, 200, { ok: true });
    return true;
  }

  if (p === "/admin/record-workspaces" && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const workspaces = ctx.store.listRecordWorkspaces();
    json(res, 200, { workspaces, totals: ctx.store.recordTotals() });
    return true;
  }

  const adminRecordExport = /^\/admin\/record-workspaces\/([^/]+)\/export$/.exec(p);
  if (adminRecordExport && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    let workspace: string;
    try {
      workspace = decodeURIComponent(adminRecordExport[1]!);
    } catch {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(workspace) || workspace.includes("..")) {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }
    const rows = ctx.store.listRecordEvents(workspace, { limit: 100_000 });
    if (rows.length === 0) {
      json(res, 404, { error: "record workspace not found or empty" });
      return true;
    }
    const body = rows.map((r) => JSON.stringify(r.event)).join("\n") + "\n";
    const stamp = new Date().toISOString().slice(0, 10);
    const safeFile = workspace.replace(/[^A-Za-z0-9._-]/g, "_");
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": `attachment; filename="record-${safeFile}-${stamp}.jsonl"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
    return true;
  }

  if (p === "/admin/record-portal-links" && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const today = new Date().toISOString().slice(0, 10);
    const links = ctx.store.listRecordPortalLinks().map((l) => ({
      id: l.id,
      workspace: l.workspace,
      job: l.job,
      binding: l.binding,
      expires: l.expires,
      revoked: l.revoked,
      created: l.created,
      openCount: l.openCount,
      lastOpenedAt: l.lastOpenedAt,
      status: l.revoked !== null ? "revoked" : l.expires < today ? "expired" : "active",
    }));
    json(res, 200, { links });
    return true;
  }

  const adminRecordPortalRevoke = /^\/admin\/record-portal-links\/([^/]+)\/([^/]+)\/revoke$/.exec(p);
  if (adminRecordPortalRevoke && req.method === "POST") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    let workspace: string;
    let id: string;
    try {
      workspace = decodeURIComponent(adminRecordPortalRevoke[1]!);
      id = decodeURIComponent(adminRecordPortalRevoke[2]!);
    } catch {
      json(res, 400, { error: "invalid workspace or link id" });
      return true;
    }
    const revoked = new Date().toISOString().slice(0, 10);
    if (!ctx.store.revokeRecordPortalLink(workspace, id, revoked)) {
      json(res, 404, { error: "portal link not found" });
      return true;
    }
    ctx.store.appendAudit({
      at: Date.now(),
      actor: access.actor,
      action: "record.portal.revoked",
      target: id,
      detail: `workspace=${workspace}`,
    });
    ctx.webhooks.emit({ actor: access.actor, action: "record.portal.revoked", target: id, detail: workspace });
    json(res, 200, { ok: true, id, workspace, revoked });
    return true;
  }

  if (p === "/admin/sign-requests" && req.method === "GET") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const rows = ctx.store.listSignRequests(200);
    const requests = rows.map((r) => JSON.parse(r.envelopeJson));
    json(res, 200, { requests });
    return true;
  }
  const adminSignDel = /^\/admin\/sign-requests\/([^/]+)$/.exec(p);
  if (adminSignDel && req.method === "DELETE") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const id = decodeURIComponent(adminSignDel[1]!);
    const existing = ctx.store.getSignRequest(id);
    if (!existing) {
      json(res, 404, { error: "signature request not found" });
      return true;
    }
    ctx.store.deleteSignRequest(id);
    ctx.store.appendAudit({ at: Date.now(), actor: access.actor, action: "signrequest.deleted", target: id, detail: "deleted by admin" });
    ctx.webhooks.emit({ actor: access.actor, action: "signrequest.deleted", target: id });
    json(res, 200, { ok: true });
    return true;
  }

  const adminHuddle = /^\/admin\/huddles(?:\/(h-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
  if (adminHuddle) {
    if (!(req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx))) return true;
    const [, huddleId, action] = adminHuddle as unknown as [string, string | undefined, string | undefined];
    if (!huddleId && req.method === "GET") {
      void ctx.huddles.adminList().then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    if (huddleId && req.method === "POST") {
      const run = action === "rekey" ? ctx.huddles.adminRekey(huddleId) : ctx.huddles.adminRemove(huddleId);
      void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  if (p === "/admin/huddle-hosts" || p === "/admin/huddle-hosts/remove") {
    const access = req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx);
    if (!access) return true;
    if (req.method === "GET" && p === "/admin/huddle-hosts") {
      void ctx.store.listHuddleHosts().then((hosts) =>
        json(res, 200, { hosts: hosts.map((h) => ({ identity: h.identity, addedAt: h.addedAt, addedBy: h.addedBy })), sharedHostCode: !!ctx.config.hostCode }),
      );
      return true;
    }
    if (req.method === "POST") {
      readBody(req, res, (body) => {
        const identity = typeof (body as { identity?: unknown }).identity === "string" ? (body as { identity: string }).identity.trim() : "";
        if (!identity) return json(res, 400, { error: "identity required" });
        if (p === "/admin/huddle-hosts/remove") {
          return void ctx.store.removeHuddleHost(identity.toLowerCase()).then(() => json(res, 200, { ok: true }));
        }
        return void ctx.huddles.addHost(identity, access.actor).then((r) => json(res, 201, r));
      });
      return true;
    }
  }

  if (p === "/admin/mail" || p === "/admin/mail/test") {
    if (!(req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx))) return true;
    if (req.method === "GET" && p === "/admin/mail") { json(res, 200, { enabled: ctx.mailer.enabled, status: ctx.mailStatus }); return true; }
    if (req.method === "POST" && p === "/admin/mail/test") {
      readBody(req, res, (body) => {
        const to = typeof (body as { to?: unknown }).to === "string" ? (body as { to: string }).to : "";
        void ctx.mailer.sendTest(to).then((r) => {
          if (r.ok) return json(res, 200, { ok: true, to: to.trim().toLowerCase(), subject: TEST_MAIL.subject });
          const status = r.reason === "off" ? 503 : r.reason === "refused" ? 400 : 502;
          return json(res, status, { ok: false, reason: r.reason, error: r.error });
        }).catch(() => json(res, 500, { error: "internal" }));
      });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  if (req.method === "GET" && p === "/admin/state") {
    const access = requireAdminRead(req, res, ctx);
    if (!access) return true;
    const e = ctx.entitlement;
    const rooms = ctx.manager.describe();
    const clients = rooms.reduce((sum, r) => sum + r.members, 0);
    const scheme = ctx.runtime.useTls ? "https" : "http";
    const { dbBytes, blobDirBytes, totalBytes } = computeStorageBytes(ctx.config.dataDir, ctx.config.blobDir);
    const blobStats = ctx.store.blobStats();
    const warnMb = ctx.config.storageWarnMb ?? 0;
    const storageWarning = warnMb > 0 && totalBytes >= warnMb * 1024 * 1024;
    const readiness = buildReadinessChecks(ctx, totalBytes);
    json(res, 200, {
      name: NAME,
      version: VERSION,
      adminEnabled: !!ctx.config.adminToken,
      adminAccess: { kind: access.kind, actor: access.actor },
      allowlistOnly: ctx.config.allowlistOnly,
      startedAt: ctx.startedAt,
      uptimeMs: Math.max(0, Date.now() - ctx.startedAt),
      storage: {
        dataDir: ctx.config.dataDir,
        blobDir: ctx.config.blobDir ?? null,
        dbBytes,
        blobDirBytes,
        blobStats,
        record: ctx.store.recordTotals(),
        totalBytes,
        storageWarnMb: warnMb,
        storageWarning,
      },
      urls: {
        publicUrl: ctx.config.publicUrl || null,
        local: `${scheme}://localhost:${ctx.runtime.port}`,
        lan: lanAddresses().map((ip) => `${scheme}://${ip}:${ctx.runtime.port}`),
      },
      clients,
      readiness,
      pkiRelay: {
        enabled: ctx.services.isEnabled("pkiRelay"),
        origin: ctx.config.pkiRelayOrigin || "*",
        path: "/pki",
      },
      services: ctx.services.snapshot(),
      mdns: { enabled: !!ctx.config.mdns },
      license: { spdx: "Apache-2.0", tier: e.tier, holder: e.holder ?? null, subject: e.subject, exp: null, seats: null },
      rooms,
      members: ctx.store.listMembers(),
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/diagnostics") {
    if (!requireAdminRead(req, res, ctx)) return true;
    void buildDiagnosticsBundle(ctx)
      .then((bundle) => {
        const body = JSON.stringify(bundle, null, 2);
        const stamp = new Date().toISOString().slice(0, 10);
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="amalgative-diagnostics-${stamp}.json"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      })
      .catch(() => json(res, 500, { error: "diagnostics failed" }));
    return true;
  }

  if (req.method === "POST" && p === "/admin/rooms") {
    if (!requireAdminWrite(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      const room = (body as { room?: string }).room;
      if (!room) return json(res, 400, { error: "room required" });
      return json(res, 201, { room, code: ctx.createRoomCode(room) });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/members") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const { id, role } = body as { id?: string; role?: string };
      const parsedRole = RoleSchema.safeParse(role);
      if (!id || !parsedRole.success) return json(res, 400, { error: "id + valid role required" });
      ctx.store.upsertMember(id.trim(), parsedRole.data);
      ctx.webhooks.emit({ actor: access.actor, action: "member.updated", target: id.trim(), detail: `role=${parsedRole.data}` });
      return json(res, 200, { ok: true });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/members/remove") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const id = (body as { id?: string }).id;
      if (!id) return json(res, 400, { error: "id required" });
      ctx.store.removeMember(id);
      ctx.webhooks.emit({ actor: access.actor, action: "member.updated", target: id, detail: "removed" });
      return json(res, 200, { ok: true });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/kick") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const { room, clientId } = body as { room?: string; clientId?: string };
      if (!room || !clientId) return json(res, 400, { error: "room + clientId required" });
      const ok = ctx.manager.kick(room, clientId);
      if (ok) ctx.webhooks.emit({ actor: access.actor, action: "member.kicked", target: `${room}:${clientId}` });
      return json(res, 200, { ok });
    });
    return true;
  }

  if (p === "/admin/permissions") {
    if (!isWorkspaceManager(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    if (req.method === "GET") {
      void ctx.store
        .loadPermissions(ctx.config.workspaceId)
        .then((model) => json(res, 200, { workspaceId: ctx.config.workspaceId, model: model ?? null }))
        .catch(() => json(res, 500, { error: "could not read the permission model" }));
      return true;
    }
    if (req.method === "PUT") {
      readBody(req, res, (body) => {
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
              assignments: parsed.data.assignments.length,
              groups: parsed.data.groups.length,
              dynamicViews: parsed.data.dynamicViews.length,
            }),
          )
          .catch(() => json(res, 500, { error: "could not save the permission model" }));
      });
      return true;
    }
  }

  if (p === "/admin/links") {
    if (!isWorkspaceManager(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    if (req.method === "GET") {
      void ctx.store.listLinks(ctx.config.workspaceId).then((links) =>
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
      return true;
    }
    if (req.method === "POST") {
      mintPublishedLink(req, res, ctx);
      return true;
    }
  }

  if (req.method === "POST" && p === "/admin/links/revoke") {
    if (!isWorkspaceManager(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const id = (body as { id?: string }).id;
      if (!id) return json(res, 400, { error: "id required" });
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
    return true;
  }

  if (req.method === "GET" && p === "/admin/owner-tokens") {
    if (!requireAdminRead(req, res, ctx)) return true;
    json(res, 200, {
      tokens: ctx.store.listScopedTokens(ctx.config.workspaceId).filter((t) => t.scope === "workspace-owner"),
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/owner-tokens") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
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
        createdBy: access.actor,
      });
      ctx.webhooks.emit({ actor: access.actor, action: "owner_token.created", target: id, detail: label });
      return json(res, 201, { id, label, scope: "workspace-owner", workspaceId: ctx.config.workspaceId, token });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/owner-tokens/revoke") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const id = typeof (body as { id?: unknown }).id === "string" ? (body as { id: string }).id.trim() : "";
      if (!id) return json(res, 400, { error: "id required" });
      if (!ctx.store.revokeScopedToken(id, Date.now())) return json(res, 404, { error: "no such token" });
      ctx.webhooks.emit({ actor: access.actor, action: "owner_token.revoked", target: id });
      return json(res, 200, { ok: true, id });
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/admin-tokens") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const tokens = ctx.store
      .listScopedTokens(ctx.config.workspaceId)
      .filter((t) => t.scope === "admin-ops" || t.scope === "admin-readonly");
    json(res, 200, { tokens });
    return true;
  }

  if (req.method === "POST" && p === "/admin/admin-tokens") {
    const access = requireRootAdmin(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const b = body as { label?: unknown; scope?: unknown };
      const label = typeof b.label === "string" ? b.label.trim() : "";
      const scope = b.scope === "admin-ops" || b.scope === "admin-readonly" ? b.scope : null;
      if (!label || label.length > 120) return json(res, 400, { error: "label (1–120 chars) required" });
      if (!scope) return json(res, 400, { error: "scope must be admin-readonly or admin-ops" });
      const id = `adm-${randomBytes(8).toString("hex")}`;
      const token = `ama_${randomBytes(32).toString("base64url")}`;
      const createdAt = Date.now();
      ctx.store.createScopedToken({
        id,
        label,
        scope,
        workspaceId: ctx.config.workspaceId,
        tokenHash: hashSecret(token),
        createdAt,
        createdBy: access.actor,
      });
      ctx.webhooks.emit({ actor: access.actor, action: "admin_token.created", target: id, detail: `${label} (${scope})` });
      return json(res, 201, { id, label, scope, workspaceId: ctx.config.workspaceId, token, createdAt });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/admin-tokens/revoke") {
    const access = requireRootAdmin(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const id = typeof (body as { id?: unknown }).id === "string" ? (body as { id: string }).id.trim() : "";
      if (!id) return json(res, 400, { error: "id required" });
      if (!ctx.store.revokeScopedToken(id, Date.now())) return json(res, 404, { error: "no such token" });
      ctx.webhooks.emit({ actor: access.actor, action: "admin_token.revoked", target: id });
      return json(res, 200, { ok: true, id });
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/auth/sessions") {
    if (!requireAdminRead(req, res, ctx)) return true;
    json(res, 200, ctx.auth.adminListSessions());
    return true;
  }

  if (req.method === "POST" && p === "/admin/auth/sessions/revoke") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const r = ctx.auth.adminRevokeSession(body);
      if (r.status < 300) {
        const b = body as { id?: string; identity?: string };
        ctx.webhooks.emit({ actor: access.actor, action: "auth.session.revoked", target: b.id ?? b.identity ?? "session" });
      }
      return json(res, r.status, r.body);
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/chat") {
    if (!requireAdminRead(req, res, ctx)) return true;
    void ctx.store
      .listChatRoomStats()
      .then((rooms) => json(res, 200, { rooms }))
      .catch(() => json(res, 500, { error: "internal" }));
    return true;
  }

  if (req.method === "GET" && p === "/admin/chat/export") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const room = (url.searchParams.get("room") ?? "").trim();
    if (!room) { json(res, 400, { error: "room required" }); return true; }
    void exportRoomChat(ctx, room)
      .then((out) => json(res, 200, out))
      .catch(() => json(res, 500, { error: "internal" }));
    return true;
  }

  if (req.method === "POST" && p === "/admin/chat/clear") {
    if (!requireAdminWrite(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      const room = typeof (body as { room?: unknown }).room === "string" ? (body as { room: string }).room.trim() : "";
      if (!room) return json(res, 400, { error: "room required" });
      void ctx.store
        .deleteRoomChat(room)
        .then(() => json(res, 200, { ok: true, room }))
        .catch(() => json(res, 500, { error: "internal" }));
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/backup") {
    const access = requireAdminRead(req, res, ctx);
    if (!access) return true;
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
      ctx.webhooks.emit({ actor: access.actor, action: "backup.downloaded", target: `amalgative-backup-${stamp}.sqlite` });
    } catch {
      if (!res.headersSent) json(res, 500, { error: "backup failed" });
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore ENOENT */
      }
    }
    return true;
  }

  if (req.method === "GET" && p === "/admin/audit") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const limitRaw = url.searchParams.get("limit");
    const beforeRaw = url.searchParams.get("beforeId");
    const action = (url.searchParams.get("action") ?? "").trim() || undefined;
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 100;
    const beforeId = beforeRaw && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
    json(res, 200, { entries: ctx.webhooks.listAudit({ limit, action, beforeId }) });
    return true;
  }

  if (req.method === "GET" && p === "/admin/webhooks") {
    if (!requireAdminRead(req, res, ctx)) return true;
    json(res, 200, { webhooks: ctx.webhooks.listWebhooks() });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks") {
    if (!requireAdminWrite(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      void ctx.webhooks.createWebhook(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks/delete") {
    if (!requireAdminWrite(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      const r = ctx.webhooks.deleteWebhook(body);
      return json(res, r.status, r.body);
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks/test") {
    if (!requireAdminWrite(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      void ctx.webhooks.sendTest(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/update-check") {
    if (!requireAdminRead(req, res, ctx)) return true;
    void checkLatestRelease(VERSION)
      .then((out) => json(res, 200, out))
      .catch(() => json(res, 200, { ok: false, currentVersion: VERSION, releaseUrl: "https://github.com/amalgative/Server/releases", error: "check failed" }));
    return true;
  }

  if (req.method === "GET" && p === "/admin/backups") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const bkpDir = join(ctx.config.dataDir, "backups");
    let backups: { file: string; bytes: number; modifiedAt: number }[] = [];
    try {
      backups = readdirSync(bkpDir)
        .filter((f) => BACKUP_FILE_RE.test(f))
        .map((f) => {
          const st = statSync(join(bkpDir, f));
          return { file: f, bytes: st.size, modifiedAt: Math.round(st.mtimeMs) };
        })
        .sort((a, b) => b.modifiedAt - a.modifiedAt);
    } catch {
      backups = [];
    }
    json(res, 200, {
      backups,
      pendingRestore: existsSync(join(ctx.config.dataDir, "rooms.db.pending-restore")),
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/backups/create") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const bkpDir = join(ctx.config.dataDir, "backups");
    mkdirSync(bkpDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19);
    const file = `amalgative-backup-${stamp}.sqlite`;
    const dest = join(bkpDir, file);
    try {
      ctx.store.backupTo(dest);
      const bytes = statSync(dest).size;
      ctx.webhooks.emit({ actor: access.actor, action: "backup.created", target: file, detail: `${bytes} bytes` });
      json(res, 201, { ok: true, file, bytes });
    } catch {
      json(res, 500, { error: "backup failed" });
    }
    return true;
  }

  if (req.method === "GET" && p === "/admin/backups/download") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const file = (url.searchParams.get("file") ?? "").trim();
    if (!file || !BACKUP_FILE_RE.test(file)) { json(res, 400, { error: "valid .sqlite file required" }); return true; }
    const full = join(ctx.config.dataDir, "backups", file);
    if (!existsSync(full)) { json(res, 404, { error: "backup not found" }); return true; }
    try {
      const buf = readFileSync(full);
      res.writeHead(200, {
        "content-type": "application/x-sqlite3",
        "content-disposition": `attachment; filename="${file}"`,
        "cache-control": "private, no-store",
        "content-length": String(buf.length),
      });
      res.end(buf);
    } catch {
      if (!res.headersSent) json(res, 500, { error: "could not read backup" });
    }
    return true;
  }

  if (req.method === "POST" && p === "/admin/backups/verify") {
    if (!requireAdminRead(req, res, ctx)) return true;
    readBody(req, res, (body) => {
      const file = typeof (body as { file?: unknown }).file === "string" ? (body as { file: string }).file.trim() : "";
      if (!file || !BACKUP_FILE_RE.test(file)) return json(res, 400, { error: "valid .sqlite file required" });
      const full = join(ctx.config.dataDir, "backups", file);
      if (!existsSync(full)) return json(res, 404, { error: "backup not found" });
      let db: DatabaseSync | null = null;
      try {
        const bytes = statSync(full).size;
        db = new DatabaseSync(full, { readOnly: true });
        const chk = db.prepare("PRAGMA integrity_check").get();
        const integrity = chk ? String(Object.values(chk)[0]) : "unknown";
        const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
        const tables = tableRows.map((r) => r.name);
        const hasCoreTables = ["rooms", "huddles", "planrooms"].every((t) => tables.includes(t));
        const ok = integrity === "ok" && hasCoreTables;
        return json(res, 200, { ok, file, bytes, integrity, tables });
      } catch (e) {
        return json(res, 200, {
          ok: false,
          file,
          bytes: 0,
          integrity: e instanceof Error ? e.message : "unreadable sqlite",
          tables: [],
        });
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/backups/stage-restore") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const b = body as { file?: unknown; confirm?: unknown };
      const file = typeof b.file === "string" ? b.file.trim() : "";
      const confirm = typeof b.confirm === "string" ? b.confirm.trim() : "";
      if (!file || !BACKUP_FILE_RE.test(file)) return json(res, 400, { error: "valid .sqlite file required" });
      if (confirm !== "RESTORE") return json(res, 400, { error: 'confirmation required (confirm: "RESTORE")' });
      const full = join(ctx.config.dataDir, "backups", file);
      if (!existsSync(full)) return json(res, 404, { error: "backup not found" });

      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(full, { readOnly: true });
        const chk = db.prepare("PRAGMA integrity_check").get();
        const integrity = chk ? String(Object.values(chk)[0]) : "unknown";
        const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
        const tables = tableRows.map((r) => r.name);
        if (integrity !== "ok" || !["rooms", "huddles", "planrooms"].every((t) => tables.includes(t))) {
          return json(res, 400, { error: `backup failed verification (${integrity})` });
        }
      } catch {
        return json(res, 400, { error: "backup is not a readable SQLite database" });
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }

      try {
        const bkpDir = join(ctx.config.dataDir, "backups");
        mkdirSync(bkpDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19);
        const preRestoreBackup = `pre-restore-${stamp}.sqlite`;
        ctx.store.backupTo(join(bkpDir, preRestoreBackup));
        const pendingPath = join(ctx.config.dataDir, "rooms.db.pending-restore");
        copyFileSync(full, pendingPath);
        ctx.webhooks.emit({ actor: access.actor, action: "backup.restore_staged", target: file, detail: preRestoreBackup });
        return json(res, 200, { ok: true, file, preRestoreBackup, restartRequired: true });
      } catch {
        return json(res, 500, { error: "could not stage restore" });
      }
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/backups/delete") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    readBody(req, res, (body) => {
      const file = typeof (body as { file?: unknown }).file === "string" ? (body as { file: string }).file.trim() : "";
      if (!file || !BACKUP_FILE_RE.test(file)) return json(res, 400, { error: "valid .sqlite file required" });
      const full = join(ctx.config.dataDir, "backups", file);
      if (!existsSync(full)) return json(res, 404, { error: "backup not found" });
      try {
        unlinkSync(full);
        ctx.webhooks.emit({ actor: access.actor, action: "backup.deleted", target: file });
        return json(res, 200, { ok: true, file });
      } catch {
        return json(res, 500, { error: "could not delete backup" });
      }
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/blobs/offload") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    if (!ctx.config.blobDir) { json(res, 400, { error: "AMED_BLOB_DIR is not configured" }); return true; }
    try {
      const result = ctx.store.offloadInlineBlobs();
      ctx.webhooks.emit({ actor: access.actor, action: "blobs.offloaded", target: ctx.config.blobDir, detail: `${result.migratedCount} blobs (${result.migratedBytes} bytes)` });
      json(res, 200, { ok: true, ...result });
    } catch {
      json(res, 500, { error: "blob offload failed" });
    }
    return true;
  }

  if (req.method === "POST" && p === "/admin/blobs/gc") {
    const access = requireAdminWrite(req, res, ctx);
    if (!access) return true;
    if (!ctx.config.blobDir) { json(res, 400, { error: "AMED_BLOB_DIR is not configured" }); return true; }
    readBody(req, res, (body) => {
      const dryRun = Boolean((body as { dryRun?: unknown })?.dryRun);
      try {
        const result = ctx.store.gcExternalBlobs({ dryRun });
        if (!dryRun) {
          ctx.webhooks.emit({ actor: access.actor, action: "blobs.gc", target: ctx.config.blobDir!, detail: `${result.orphanCount} orphans (${result.reclaimedBytes} bytes)` });
        }
        return json(res, 200, { ok: true, ...result });
      } catch {
        return json(res, 500, { error: "blob garbage collection failed" });
      }
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/logs") {
    if (!requireAdminRead(req, res, ctx)) return true;
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 120;
    json(res, 200, { entries: ctx.logBuffer ? ctx.logBuffer.list(limit) : [] });
    return true;
  }

  if (req.method === "GET" && p === "/admin/events") {
    if (!requireAdminRead(req, res, ctx)) return true;
    if (!ctx.adminEvents) { json(res, 503, { error: "live event stream unavailable" }); return true; }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    if (!ctx.adminEvents.add(res)) {
      res.end("event: error\ndata: {\"error\":\"too many streams\"}\n\n");
      return true;
    }
    res.write("event: ready\ndata: {\"ok\":true}\n\n");
    return true;
  }

  if (p === "/admin/settings") {
    const access = req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const file = ctx.config.settingsFile;
    if (req.method === "GET") {
      if (!file) {
        json(res, 200, { writable: false, settingsFile: null, values: {}, secretFlags: {} });
        return true;
      }
      let parsed: Record<string, string | undefined> = {};
      if (existsSync(file)) {
        try {
          parsed = parseEnv(readFileSync(file, "utf8"));
        } catch {
          parsed = {};
        }
      }
      const values: Record<string, string> = {};
      for (const k of EDITABLE_SETTING_KEYS) {
        values[k] = typeof parsed[k] === "string" ? parsed[k]! : "";
      }
      const secretFlags: Record<string, boolean> = {};
      for (const k of WRITE_ONLY_SETTING_KEYS) {
        secretFlags[k] = typeof parsed[k] === "string" && parsed[k]!.length > 0;
      }
      json(res, 200, { writable: true, settingsFile: file, values, secretFlags });
      return true;
    }
    if (req.method === "PUT") {
      if (!file) { json(res, 409, { error: "settings file is not configured (set AMED_ENV_FILE or run packaged build)" }); return true; }
      readBody(req, res, (body) => {
        const raw = (body as { values?: unknown }).values;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return json(res, 400, { error: "values object required" });
        }
        const allowed = new Set<string>([...EDITABLE_SETTING_KEYS, ...WRITE_ONLY_SETTING_KEYS]);
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (!allowed.has(k)) return json(res, 400, { error: `setting ${k} is not editable via /admin/settings` });
          if (v === undefined || v === null) continue;
          const s = String(v).trim();
          if (s.length > 1000 || /[\r\n]/.test(s)) return json(res, 400, { error: `invalid value for ${k}` });
          if (k === "AMED_AUTH_MODE" && s && !["off", "optional", "required"].includes(s)) {
            return json(res, 400, { error: "AMED_AUTH_MODE must be off, optional, or required" });
          }
          if ((k === "AMED_BACKUP_INTERVAL_HOURS" || k === "AMED_BACKUP_KEEP" || k === "AMED_STORAGE_WARN_MB" || k === "AMED_MAX_STORAGE_MB") && s && !/^\d+$/.test(s)) {
            return json(res, 400, { error: `${k} must be a non-negative integer` });
          }
          if ((WRITE_ONLY_SETTING_KEYS as readonly string[]).includes(k) && s === "") continue;
          clean[k] = s;
        }
        try {
          const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, upsertEnvText(prev, clean), { mode: 0o600 });
          ctx.webhooks.emit({ actor: access.actor, action: "settings.updated", target: file, detail: Object.keys(clean).join(",") });
          return json(res, 200, { ok: true, updated: Object.keys(clean), restartRequired: true });
        } catch {
          return json(res, 500, { error: "could not write settings file" });
        }
      });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  if (p === "/admin/services") {
    const access = req.method === "GET" ? requireAdminRead(req, res, ctx) : requireAdminWrite(req, res, ctx);
    if (!access) return true;
    const payload = (extra?: Record<string, unknown>) => {
      const services = ctx.services.describe();
      const enabledCount = services.filter((s) => s.enabled).length;
      return { ...(extra ?? {}), services, enabledCount, totalCount: services.length };
    };
    if (req.method === "GET") {
      json(res, 200, payload());
      return true;
    }
    if (req.method === "PUT") {
      readBody(req, res, (body) => {
        const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
        const updates: Array<[string, boolean | null]> = [];
        if ("service" in b) {
          if (typeof b.service !== "string" || !isServiceKey(b.service)) {
            return json(res, 400, { error: "valid service and enabled boolean required" });
          }
          if (b.enabled !== null && typeof b.enabled !== "boolean") {
            return json(res, 400, { error: "valid service and enabled boolean required" });
          }
          updates.push([b.service, b.enabled]);
        } else if (b.services && typeof b.services === "object" && !Array.isArray(b.services)) {
          for (const [k, v] of Object.entries(b.services as Record<string, unknown>)) {
            if (!isServiceKey(k)) {
              return json(res, 400, { error: `unknown service key: ${k}`, allowed: SERVICE_KEYS });
            }
            if (v !== null && typeof v !== "boolean") {
              return json(res, 400, { error: `enabled value for ${k} must be boolean or null` });
            }
            updates.push([k, v]);
          }
          if (updates.length === 0) {
            return json(res, 400, { error: "valid service and enabled boolean required" });
          }
        } else {
          return json(res, 400, { error: "valid service and enabled boolean required" });
        }
        // Validate host locks before mutating any key in a batch update.
        for (const [key, val] of updates) {
          const lockReason = ctx.services.isLocked(key as (typeof SERVICE_KEYS)[number]);
          if (lockReason && val === true) {
            return json(res, 403, { error: lockReason, service: key });
          }
        }
        const changed: string[] = [];
        for (const [key, val] of updates) {
          const result = ctx.services.setEnabled(key as (typeof SERVICE_KEYS)[number], val, access.actor);
          if (!result.ok) {
            return json(res, result.status, { error: result.error, service: key });
          }
          if (result.changed) changed.push(key);
          ctx.webhooks.emit({
            actor: access.actor,
            action: "service.toggled",
            target: key,
            detail: val === null ? "reset" : val ? "enabled" : "disabled",
          });
        }
        return json(res, 200, payload({ ok: true, changed }));
      });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  return false;
}
