/**
 * First-class Amalgative Record HTTP API routes:
 *
 *   POST /record/workspaces/:workspace/events/sync   append-only set-union event-log sync
 *   PUT  /record/workspaces/:workspace/blobs/:id     content-addressed document/photo upload
 *   GET  /record/workspaces/:workspace/blobs/:id     fetch blob bytes or 302 presigned S3/R2 redirect
 *   POST /record/workspaces/:workspace/portal-links  create scoped expiring opaque portal link (token shown once)
 *   GET  /record/workspaces/:workspace/portal-links  list portal links (never returns token or tokenHash)
 *   POST /record/workspaces/:workspace/portal-links/:id/revoke  revoke portal link immediately
 *   GET  /record/portal/:token                       public scoped portal view (no account required)
 *
 * Matches `Amalgative Record/src/ipc/server-client.ts` and `src/portal/link.ts` byte-for-byte.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hashSecret } from "@amalgative/protocol";
import type { RecordEventRowInput, RecordPortalLinkRecord } from "@amalgative/storage";
import {
  HTML_SECURITY_HEADERS,
  isAdmin,
  isAdminOperator,
  json,
  readBody,
  readPdfCapped,
  serviceDisabled,
  storageQuotaExceeded,
  type HttpCtx,
} from "./httpUtils.ts";

const RECORD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SYNC_BODY_BYTES = 16 * 1024 * 1024;
const EVENT_STRINGS = ["id", "device", "wallClock", "actor", "subject", "workspace", "type"] as const;

type PortalRefusal = "unknown" | "revoked" | "expired" | "wrong-scope";

function portalRefusalMessage(r: PortalRefusal): string {
  if (r === "revoked") return "This link has been turned off. Ask whoever sent it for a new one.";
  if (r === "expired") return "This link has expired. Ask whoever sent it for a new one.";
  return "This link is not valid.";
}

function portalTodayYmd(): string {
  return new Date().toISOString().slice(0, 10);
}

function safePortalDto(link: RecordPortalLinkRecord) {
  return {
    id: link.id,
    workspace: link.workspace,
    job: link.job,
    binding: link.binding,
    expires: link.expires,
    revoked: link.revoked,
    created: link.created,
    openCount: link.openCount,
    lastOpenedAt: link.lastOpenedAt,
  };
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function renderPortalPage(opts: { title: string; subtitle: string; bodyHtml: string }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(opts.title)}</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#0f1013;color:#e6e8ec;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}.card{width:100%;max-width:600px;background:#16181d;border:1px solid #2a2e37;border-radius:6px;padding:24px}h1{margin:0 0 6px;font-size:18px}.muted{color:#9aa0ab;font-size:13px;margin:0 0 16px}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#cbd5e1}ul{margin:12px 0 0;padding-left:18px}li{margin:4px 0}</style></head><body><div class="card"><h1>${escHtml(opts.title)}</h1><p class="muted">${escHtml(opts.subtitle)}</p>${opts.bodyHtml}</div></body></html>`;
}

export function recordBlobKey(workspace: string, id: string): string {
  return `record/${workspace}/${id}`;
}

function isSafeRecordId(value: string): boolean {
  return RECORD_ID_RE.test(value) && !value.includes("..");
}

function safeEqHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function bearerToken(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return "";
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1]!.trim() : "";
}

function canAccessRecord(req: IncomingMessage, bodyHostCode: string, ctx: HttpCtx): boolean {
  if (isAdminOperator(req, ctx) || isAdmin(req, ctx)) return true;
  const tok = bearerToken(req);
  if (tok && ctx.auth.verifySession(tok).kind === "valid") return true;
  const hostCode = ctx.config.hostCode?.trim();
  if (!hostCode) return true; // open LAN mode when hostCode unset (matches signRequests.ts)
  const headerCode = typeof req.headers["x-host-code"] === "string" ? req.headers["x-host-code"].trim() : "";
  const provided = bodyHostCode || headerCode;
  return Boolean(provided) && safeEqHex(hashSecret(provided), hashSecret(hostCode));
}

function validateRecordEvent(raw: unknown, workspace: string, index: number): { ok: true; row: RecordEventRowInput } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: `event ${index + 1}: not an object` };
  }
  const o = raw as Record<string, unknown>;
  for (const k of EVENT_STRINGS) {
    if (typeof o[k] !== "string") {
      return { ok: false, error: `event ${index + 1}: ${k} is missing or not a string` };
    }
  }
  if (typeof o.clock !== "number" || !Number.isInteger(o.clock) || o.clock < 0) {
    return { ok: false, error: `event ${index + 1}: clock must be a non-negative integer` };
  }
  if (!Array.isArray(o.deps) || o.deps.some((d) => typeof d !== "string")) {
    return { ok: false, error: `event ${index + 1}: deps must be an array of strings` };
  }
  if (typeof o.seenAt !== "object" || o.seenAt === null || Array.isArray(o.seenAt)) {
    return { ok: false, error: `event ${index + 1}: seenAt must be an object` };
  }
  if (o.id !== `${o.device}:${o.clock}`) {
    return { ok: false, error: `event ${index + 1}: id "${String(o.id)}" does not match device and clock` };
  }
  if (!("payload" in o)) {
    return { ok: false, error: `event ${index + 1}: payload is missing` };
  }
  if (o.workspace !== workspace) {
    return { ok: false, error: `event ${index + 1}: workspace "${String(o.workspace)}" does not match "${workspace}"` };
  }
  return {
    ok: true,
    row: {
      id: o.id as string,
      device: o.device as string,
      clock: o.clock as number,
      wallClock: o.wallClock as string,
      eventJson: JSON.stringify(o),
    },
  };
}

function sanitizeHeaderValue(value: string, maxLen = 200): string {
  return value.replace(/[\r\n\0]+/g, " ").trim().slice(0, maxLen);
}

export function handleRecordHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): boolean {
  const p = url.pathname;
  if (p !== "/record" && !p.startsWith("/record/")) return false;

  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  res.setHeader("access-control-expose-headers", "etag, x-record-hint");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, PUT, POST, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, x-host-code, x-record-hint",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    res.end();
    return true;
  }

  if (!ctx.services.isEnabled("record")) {
    serviceDisabled(res, "record");
    return true;
  }

  // GET /record/portal/:token (unauthenticated opaque token, §8.1/§8.2)
  const portalMatch = /^\/record\/portal\/([^/]+)$/.exec(p);
  if (portalMatch) {
    if (req.method !== "GET") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    let token: string;
    try {
      token = decodeURIComponent(portalMatch[1]!).trim();
    } catch {
      token = "";
    }
    const wantsHtml = typeof req.headers.accept === "string" && req.headers.accept.includes("text/html");
    const sendRefusal = (status: number, reason: PortalRefusal) => {
      const msg = portalRefusalMessage(reason);
      if (wantsHtml) {
        res.writeHead(status, HTML_SECURITY_HEADERS);
        res.end(renderPortalPage({ title: "Link unavailable", subtitle: msg, bodyHtml: "" }));
        return;
      }
      json(res, status, { reason, error: msg });
    };

    if (!token) {
      sendRefusal(404, "unknown");
      return true;
    }
    const tokenHash = hashSecret(token);
    if (!ctx.linkLimiter.allow(`rec-portal:${tokenHash}`, Date.now())) {
      json(res, 429, { error: "too many requests" });
      return true;
    }
    const link = ctx.store.findRecordPortalLinkByHash(tokenHash);
    // Exact refusal order from Amalgative Record/src/portal/link.ts:
    // unknown -> revoked -> wrong-scope -> expired (inclusive of final day).
    if (!link) {
      sendRefusal(404, "unknown");
      return true;
    }
    if (link.revoked !== null) {
      sendRefusal(410, "revoked");
      return true;
    }
    const scopeJob = url.searchParams.get("job");
    const scopeBinding = url.searchParams.get("binding");
    if ((scopeJob !== null && scopeJob !== link.job) || (scopeBinding !== null && scopeBinding !== link.binding)) {
      sendRefusal(403, "wrong-scope");
      return true;
    }
    if (link.expires < portalTodayYmd()) {
      sendRefusal(410, "expired");
      return true;
    }

    const nowMs = Date.now();
    ctx.store.recordRecordPortalOpen(link.id, nowMs);
    ctx.store.appendAudit({
      at: nowMs,
      actor: `portal:${link.binding}`,
      action: "record.portal.opened",
      target: link.id,
      detail: `job=${link.job}`,
    });
    ctx.webhooks.emit({
      actor: `portal:${link.binding}`,
      action: "record.portal.opened",
      target: link.id,
      detail: JSON.stringify({ workspace: link.workspace, job: link.job, binding: link.binding }),
    });

    const jobSubject = `job/${link.job}`;
    const scopedEvents = ctx.store
      .listRecordEvents(link.workspace, { limit: 5000 })
      .map((r) => r.event)
      .filter((ev) => ev.subject === jobSubject);

    if (wantsHtml) {
      const itemsHtml = scopedEvents.length > 0
        ? `<ul>${scopedEvents.slice(-50).map((ev) => `<li><code>${escHtml(String(ev.type ?? ""))}</code> &middot; ${escHtml(String(ev.wallClock ?? ""))}</li>`).join("")}</ul>`
        : `<p class="muted">No synced events recorded for this job yet.</p>`;
      res.writeHead(200, HTML_SECURITY_HEADERS);
      res.end(
        renderPortalPage({
          title: `Record Portal — ${link.job}`,
          subtitle: `Scoped binding: ${link.binding} · Expires ${link.expires}`,
          bodyHtml: `<p class="muted">Showing ${scopedEvents.length} scoped event(s) for <code>${escHtml(jobSubject)}</code>.</p>${itemsHtml}`,
        }),
      );
      return true;
    }

    json(res, 200, {
      ok: true,
      workspace: link.workspace,
      link: {
        id: link.id,
        job: link.job,
        binding: link.binding,
        expires: link.expires,
        created: link.created,
        openCount: link.openCount + 1,
      },
      events: scopedEvents,
    });
    return true;
  }

  // POST / GET /record/workspaces/:workspace/portal-links
  const portalListMatch = /^\/record\/workspaces\/([^/]+)\/portal-links$/.exec(p);
  if (portalListMatch) {
    let workspace: string;
    try {
      workspace = decodeURIComponent(portalListMatch[1]!);
    } catch {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }
    if (!isSafeRecordId(workspace)) {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }
    if (req.method === "GET") {
      if (!canAccessRecord(req, "", ctx)) {
        json(res, 403, { error: "host code, session token, or admin bearer required" });
        return true;
      }
      const links = ctx.store.listRecordPortalLinks(workspace).map(safePortalDto);
      json(res, 200, { workspace, links });
      return true;
    }
    if (req.method === "POST") {
      readBody(req, res, (rawBody) => {
        const b = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
        const bodyHostCode = typeof b.hostCode === "string" ? b.hostCode.trim() : "";
        if (!canAccessRecord(req, bodyHostCode, ctx)) {
          json(res, 403, { error: "host code, session token, or admin bearer required" });
          return;
        }
        const job = typeof b.job === "string" ? b.job.trim() : "";
        const binding = typeof b.binding === "string" ? b.binding.trim() : "";
        const expires = typeof b.expires === "string" ? b.expires.trim() : "";
        if (!isSafeRecordId(job) || !isSafeRecordId(binding)) {
          json(res, 400, { error: "valid job and binding identifiers are required" });
          return;
        }
        if (!YMD_RE.test(expires)) {
          json(res, 400, { error: "expires (YYYY-MM-DD) is required" });
          return;
        }
        const token = `recp_${randomBytes(24).toString("base64url")}`;
        const id = `rpl_${randomBytes(8).toString("hex")}`;
        const created = portalTodayYmd();
        ctx.store.createRecordPortalLink({
          id,
          workspace,
          job,
          binding,
          tokenHash: hashSecret(token),
          expires,
          revoked: null,
          created,
        });
        const scheme = ctx.runtime.useTls ? "https" : "http";
        const reqHost = typeof req.headers.host === "string" && req.headers.host.trim()
          ? req.headers.host.trim()
          : `localhost:${ctx.runtime.port}`;
        const base = (ctx.config.publicUrl || `${scheme}://${reqHost}`).replace(/\/+$/, "");
        const link = ctx.store.findRecordPortalLinkByHash(hashSecret(token))!;
        json(res, 201, {
          link: safePortalDto(link),
          token,
          portalUrl: `${base}/record/portal/${token}`,
        });
      });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  // POST /record/workspaces/:workspace/portal-links/:id/revoke
  const portalRevokeMatch = /^\/record\/workspaces\/([^/]+)\/portal-links\/([^/]+)\/revoke$/.exec(p);
  if (portalRevokeMatch) {
    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    let workspace: string;
    let id: string;
    try {
      workspace = decodeURIComponent(portalRevokeMatch[1]!);
      id = decodeURIComponent(portalRevokeMatch[2]!);
    } catch {
      json(res, 400, { error: "invalid workspace or link id" });
      return true;
    }
    if (!isSafeRecordId(workspace) || !isSafeRecordId(id)) {
      json(res, 400, { error: "invalid workspace or link id" });
      return true;
    }
    readBody(req, res, (rawBody) => {
      const b = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const bodyHostCode = typeof b.hostCode === "string" ? b.hostCode.trim() : "";
      if (!canAccessRecord(req, bodyHostCode, ctx)) {
        json(res, 403, { error: "host code, session token, or admin bearer required" });
        return;
      }
      const revoked = portalTodayYmd();
      if (!ctx.store.revokeRecordPortalLink(workspace, id, revoked)) {
        json(res, 404, { error: "portal link not found" });
        return;
      }
      ctx.store.appendAudit({
        at: Date.now(),
        actor: "record",
        action: "record.portal.revoked",
        target: id,
        detail: `workspace=${workspace}`,
      });
      ctx.webhooks.emit({ actor: "record", action: "record.portal.revoked", target: id, detail: workspace });
      json(res, 200, { ok: true, id, revoked });
    });
    return true;
  }

  // POST /record/workspaces/:workspace/events/sync
  const syncMatch = /^\/record\/workspaces\/([^/]+)\/events\/sync$/.exec(p);
  if (syncMatch) {
    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return true;
    }
    let workspace: string;
    try {
      workspace = decodeURIComponent(syncMatch[1]!);
    } catch {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }
    if (!isSafeRecordId(workspace)) {
      json(res, 400, { error: "invalid workspace id" });
      return true;
    }

    readBody(
      req,
      res,
      (rawBody) => {
        const body = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : {};
        const bodyHostCode = typeof body.hostCode === "string" ? body.hostCode.trim() : "";
        if (!canAccessRecord(req, bodyHostCode, ctx)) {
          json(res, 403, { error: "host code, session token, or admin bearer required" });
          return;
        }
        if (body.workspace !== undefined && body.workspace !== workspace) {
          json(res, 400, { error: "workspace in body does not match route parameter" });
          return;
        }

        let sinceSeq: number | null = null;
        if (body.sinceCursor !== undefined && body.sinceCursor !== null && body.sinceCursor !== "") {
          if (typeof body.sinceCursor !== "string" || !/^\d+$/.test(body.sinceCursor.trim())) {
            json(res, 400, { error: "sinceCursor must be a numeric cursor string or null" });
            return;
          }
          sinceSeq = Number(body.sinceCursor.trim());
        }

        if (!Array.isArray(body.events)) {
          json(res, 400, { error: "events array is required" });
          return;
        }

        const rows: RecordEventRowInput[] = [];
        for (let i = 0; i < body.events.length; i++) {
          const check = validateRecordEvent(body.events[i], workspace, i);
          if (!check.ok) {
            json(res, 400, { error: check.error });
            return;
          }
          rows.push(check.row);
        }

        const result = ctx.store.syncRecordEvents(workspace, rows, { sinceSeq });
        ctx.webhooks.emit({
          actor: "record",
          action: "record.synced",
          target: workspace,
          detail: JSON.stringify({
            workspace,
            accepted: result.accepted,
            totalEvents: result.totalEvents,
          }),
        });
        json(res, 200, {
          accepted: result.accepted,
          cursor: result.cursor,
          events: result.events,
        });
      },
      MAX_SYNC_BODY_BYTES,
    );
    return true;
  }

  // PUT / GET /record/workspaces/:workspace/blobs/:id
  const blobMatch = /^\/record\/workspaces\/([^/]+)\/blobs\/([^/]+)$/.exec(p);
  if (blobMatch) {
    let workspace: string;
    let blobId: string;
    try {
      workspace = decodeURIComponent(blobMatch[1]!);
      blobId = decodeURIComponent(blobMatch[2]!);
    } catch {
      json(res, 400, { error: "invalid workspace or blob id" });
      return true;
    }
    if (!isSafeRecordId(workspace) || !isSafeRecordId(blobId)) {
      json(res, 400, { error: "invalid workspace or blob id" });
      return true;
    }
    if (!canAccessRecord(req, "", ctx)) {
      json(res, 403, { error: "host code, session token, or admin bearer required" });
      return true;
    }

    const blobStore = ctx.recordBlobStore ?? ctx.store.asBlobStore();
    const key = recordBlobKey(workspace, blobId);

    if (req.method === "PUT") {
      const declaredBytes = Math.max(0, Number(req.headers["content-length"]) || 0);
      const preQuotaErr = storageQuotaExceeded(ctx, declaredBytes);
      if (preQuotaErr) {
        json(res, 413, { error: preQuotaErr });
        return true;
      }
      const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;
      const contentType = sanitizeHeaderValue(
        typeof req.headers["content-type"] === "string" && req.headers["content-type"].trim()
          ? req.headers["content-type"]
          : "application/octet-stream",
        128,
      ) || "application/octet-stream";
      const hint = sanitizeHeaderValue(
        typeof req.headers["x-record-hint"] === "string" ? req.headers["x-record-hint"] : "",
        200,
      );

      readPdfCapped(req, res, cap, (bytes, sha256) => {
        void (async () => {
          const existing = ctx.store.getRecordBlobMeta(workspace, blobId);
          if (existing) {
            return json(res, 201, {
              id: existing.id,
              workspace: existing.workspace,
              size: existing.sizeBytes,
              etag: existing.sha256,
              contentType: existing.contentType,
              alreadyStored: true,
            });
          }
          const postQuotaErr =
            storageQuotaExceeded(ctx, bytes.byteLength) ??
            (ctx.checkStorageQuota ? await ctx.checkStorageQuota(bytes.byteLength) : null);
          if (postQuotaErr) {
            return json(res, 413, { error: postQuotaErr });
          }

          await blobStore.put(key, bytes, { contentType });
          ctx.store.upsertRecordBlobMeta({
            workspace,
            id: blobId,
            blobKey: key,
            contentType,
            hint,
            sizeBytes: bytes.byteLength,
            sha256,
            createdAt: Date.now(),
          });
          return json(res, 201, {
            id: blobId,
            workspace,
            size: bytes.byteLength,
            etag: sha256,
            contentType,
            alreadyStored: false,
          });
        })().catch(() => {
          if (!res.headersSent) json(res, 500, { error: "failed to store blob" });
        });
      });
      return true;
    }

    if (req.method === "GET") {
      void (async () => {
        const meta = ctx.store.getRecordBlobMeta(workspace, blobId);
        const targetKey = meta?.blobKey ?? key;
        if (meta && typeof blobStore.presignGet === "function") {
          const signedUrl = await blobStore.presignGet(targetKey, {
            contentType: meta.contentType,
            filename: meta.hint || blobId,
          });
          if (signedUrl) {
            res.writeHead(302, {
              location: signedUrl,
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            });
            res.end();
            return;
          }
        }
        const bytes = await blobStore.get(targetKey);
        if (!bytes) {
          json(res, 404, { error: "blob not found" });
          return;
        }
        const etag = meta?.sha256 ?? createHash("sha256").update(bytes).digest("hex");
        res.writeHead(200, {
          "content-type": meta?.contentType || "application/octet-stream",
          "content-length": String(bytes.byteLength),
          etag: `"${etag}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
          ...(meta?.hint ? { "x-record-hint": meta.hint } : {}),
        });
        res.end(Buffer.from(bytes));
      })().catch(() => {
        if (!res.headersSent) json(res, 500, { error: "failed to read blob" });
      });
      return true;
    }

    json(res, 405, { error: "method not allowed" });
    return true;
  }

  json(res, 404, { error: "not found" });
  return true;
}
