/**
 * `/admin/*` HTTP API routes, including readiness status and redacted diagnostics download.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  buildDiagnosticsBundle,
  buildReadinessChecks,
  computeStorageBytes,
  exportRoomChat,
  isAdmin,
  isWorkspaceManager,
  json,
  NAME,
  readBody,
  readRaw,
  VERSION,
  type HttpCtx,
} from "./httpUtils.ts";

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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
            ctx.webhooks.emit({ actor: "admin", action: "planroom.deleted", target: targetId });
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
            ctx.webhooks.emit({ actor: "admin", action: "draftspace.deleted", target: targetId });
          }
          json(res, r.status, r.body);
        })
        .catch(() => json(res, 500, { error: "internal" }));
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  const adminHuddle = /^\/admin\/huddles(?:\/(h-[a-z2-7]{16})\/(rekey|delete))?$/.exec(p);
  if (adminHuddle) {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
        return void ctx.huddles.addHost(identity, "admin").then((r) => json(res, 201, r));
      });
      return true;
    }
  }

  if (p === "/admin/mail" || p === "/admin/mail/test") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
      allowlistOnly: ctx.config.allowlistOnly,
      startedAt: ctx.startedAt,
      uptimeMs: Math.max(0, Date.now() - ctx.startedAt),
      storage: {
        dataDir: ctx.config.dataDir,
        blobDir: ctx.config.blobDir ?? null,
        dbBytes,
        blobDirBytes,
        blobStats,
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
        enabled: !!ctx.config.pkiRelay,
        origin: ctx.config.pkiRelayOrigin || "*",
        path: "/pki",
      },
      license: { spdx: "Apache-2.0", tier: e.tier, holder: e.holder ?? null, subject: e.subject, exp: null, seats: null },
      rooms,
      members: ctx.store.listMembers(),
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/diagnostics") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const room = (body as { room?: string }).room;
      if (!room) return json(res, 400, { error: "room required" });
      return json(res, 201, { room, code: ctx.createRoomCode(room) });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/members") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const { id, role } = body as { id?: string; role?: string };
      const parsedRole = RoleSchema.safeParse(role);
      if (!id || !parsedRole.success) return json(res, 400, { error: "id + valid role required" });
      ctx.store.upsertMember(id.trim(), parsedRole.data);
      ctx.webhooks.emit({ actor: "admin", action: "member.updated", target: id.trim(), detail: `role=${parsedRole.data}` });
      return json(res, 200, { ok: true });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/members/remove") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const id = (body as { id?: string }).id;
      if (!id) return json(res, 400, { error: "id required" });
      ctx.store.removeMember(id);
      ctx.webhooks.emit({ actor: "admin", action: "member.updated", target: id, detail: "removed" });
      return json(res, 200, { ok: true });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/kick") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const { room, clientId } = body as { room?: string; clientId?: string };
      if (!room || !clientId) return json(res, 400, { error: "room + clientId required" });
      return json(res, 200, { ok: ctx.manager.kick(room, clientId) });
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    json(res, 200, { tokens: ctx.store.listScopedTokens(ctx.config.workspaceId) });
    return true;
  }

  if (req.method === "POST" && p === "/admin/owner-tokens") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
        createdBy: "admin",
      });
      ctx.webhooks.emit({ actor: "admin", action: "owner_token.created", target: id, detail: label });
      return json(res, 201, { id, label, scope: "workspace-owner", workspaceId: ctx.config.workspaceId, token });
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/owner-tokens/revoke") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const id = typeof (body as { id?: unknown }).id === "string" ? (body as { id: string }).id.trim() : "";
      if (!id) return json(res, 400, { error: "id required" });
      if (!ctx.store.revokeScopedToken(id, Date.now())) return json(res, 404, { error: "no such token" });
      ctx.webhooks.emit({ actor: "admin", action: "owner_token.revoked", target: id });
      return json(res, 200, { ok: true, id });
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/auth/sessions") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    json(res, 200, ctx.auth.adminListSessions());
    return true;
  }

  if (req.method === "POST" && p === "/admin/auth/sessions/revoke") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const r = ctx.auth.adminRevokeSession(body);
      if (r.status < 300) {
        const b = body as { id?: string; identity?: string };
        ctx.webhooks.emit({ actor: "admin", action: "auth.session.revoked", target: b.id ?? b.identity ?? "session" });
      }
      return json(res, r.status, r.body);
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/chat") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    void ctx.store
      .listChatRoomStats()
      .then((rooms) => json(res, 200, { rooms }))
      .catch(() => json(res, 500, { error: "internal" }));
    return true;
  }

  if (req.method === "GET" && p === "/admin/chat/export") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    const room = (url.searchParams.get("room") ?? "").trim();
    if (!room) { json(res, 400, { error: "room required" }); return true; }
    void exportRoomChat(ctx, room)
      .then((out) => json(res, 200, out))
      .catch(() => json(res, 500, { error: "internal" }));
    return true;
  }

  if (req.method === "POST" && p === "/admin/chat/clear") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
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
    return true;
  }

  if (req.method === "GET" && p === "/admin/audit") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    const limitRaw = url.searchParams.get("limit");
    const beforeRaw = url.searchParams.get("beforeId");
    const action = (url.searchParams.get("action") ?? "").trim() || undefined;
    const limit = limitRaw && /^\d+$/.test(limitRaw) ? Number(limitRaw) : 100;
    const beforeId = beforeRaw && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
    json(res, 200, { entries: ctx.webhooks.listAudit({ limit, action, beforeId }) });
    return true;
  }

  if (req.method === "GET" && p === "/admin/webhooks") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    json(res, 200, { webhooks: ctx.webhooks.listWebhooks() });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      void ctx.webhooks.createWebhook(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks/delete") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      const r = ctx.webhooks.deleteWebhook(body);
      return json(res, r.status, r.body);
    });
    return true;
  }

  if (req.method === "POST" && p === "/admin/webhooks/test") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    readBody(req, res, (body) => {
      void ctx.webhooks.sendTest(body).then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
    });
    return true;
  }

  if (req.method === "GET" && p === "/admin/update-check") {
    if (!isAdmin(req, ctx)) { json(res, 401, { error: "unauthorized" }); return true; }
    void checkLatestRelease(VERSION)
      .then((out) => json(res, 200, out))
      .catch(() => json(res, 200, { ok: false, currentVersion: VERSION, releaseUrl: "https://github.com/amalgative/Server/releases", error: "check failed" }));
    return true;
  }

  return false;
}
