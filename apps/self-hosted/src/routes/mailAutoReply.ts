/**
 * Self-hosted 24/7 Mail Auto-Reply HTTP API routes (`/mail/auto-reply*`).
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { hashSecret } from "@amalgative/protocol";
import { isMailbox, normaliseAddress } from "../mail.ts";
import { ruleToDto } from "../mailAutoReply.ts";
import { isAdmin, json, readRaw, serviceDisabled, type HttpCtx } from "./httpUtils.ts";

const MAX_AUTO_REPLY_BODY = 2 * 1024 * 1024;
const BLOCKED_METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "fd00:ec2::254"]);

function authenticateOwner(req: IncomingMessage, ctx: HttpCtx): string | null {
  if (isAdmin(req, ctx)) return "admin";
  const hdr = req.headers.authorization;
  if (!hdr) return null;
  const m = /^Bearer\s+(.+)$/i.exec(hdr.trim());
  const tok = m ? m[1]!.trim() : "";
  if (!tok) return null;
  if (ctx.store.findActiveScopedToken(hashSecret(tok), ctx.config.workspaceId, "admin-ops")) {
    return "admin";
  }
  if (!tok.startsWith("ams_")) return null;
  const sv = ctx.auth.verifySession(tok);
  if (sv.kind !== "valid") return null;
  if (ctx.config.allowlistOnly && !ctx.store.getMember(sv.session.identity)) return null;
  return sv.session.identity.toLowerCase();
}

function validateMailHost(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const host = raw.trim();
  if (!host || host.length > 255 || /[\s/\\@\r\n\0]/.test(host)) return null;
  if (BLOCKED_METADATA_HOSTS.has(host.toLowerCase())) return null;
  return host;
}

function validatePort(raw: unknown, fallback: number): number | null {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 65535) return null;
  return raw;
}

function validateTls(raw: unknown): "implicit" | "starttls" | null {
  if (raw === undefined || raw === null || raw === "") return "implicit";
  if (raw === "implicit" || raw === "starttls") return raw;
  return null;
}

function parseNullableInt(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.floor(raw);
  return undefined;
}

export function handleMailAutoReplyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: HttpCtx,
): boolean {
  const p = url.pathname;
  if (p !== "/mail/auto-reply" && p !== "/mail/auto-reply/reset-log") return false;

  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    res.end();
    return true;
  }

  if (ctx.mailAutoReplyDisabled || !ctx.mailAutoReply) {
    json(res, 403, { error: "24/7 mail auto-reply is only available on self-hosted Amalgative Server (not Cloud)" });
    return true;
  }

  if (!ctx.services.isEnabled("mailAutoReply")) {
    serviceDisabled(res, "mailAutoReply");
    return true;
  }

  const ownerId = authenticateOwner(req, ctx);
  if (!ownerId) {
    json(res, 401, { error: "unauthorized" });
    return true;
  }

  const svc = ctx.mailAutoReply;

  if (p === "/mail/auto-reply" && req.method === "GET") {
    const email = normaliseAddress(url.searchParams.get("email") ?? "");
    if (!email || !isMailbox(email)) {
      json(res, 400, { error: "valid email query parameter is required" });
      return true;
    }
    const existing = ctx.store.getMailAutoReplyRule(ownerId, email);
    if (!existing) {
      json(res, 404, { error: "auto-reply rule not found" });
      return true;
    }
    json(res, 200, ruleToDto(ctx.store, existing));
    return true;
  }

  if (p === "/mail/auto-reply" && req.method === "DELETE") {
    const email = normaliseAddress(url.searchParams.get("email") ?? "");
    if (!email || !isMailbox(email)) {
      json(res, 400, { error: "valid email query parameter is required" });
      return true;
    }
    const deleted = ctx.store.deleteMailAutoReplyRule(ownerId, email);
    json(res, 200, { ok: true, deleted });
    return true;
  }

  if (p === "/mail/auto-reply" && req.method === "PUT") {
    readRaw(req, res, MAX_AUTO_REPLY_BODY, (raw) => {
      let body: Record<string, unknown>;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        return json(res, 400, { error: "bad json" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(res, 400, { error: "object body required" });
      }

      const email = normaliseAddress(typeof body.email === "string" ? body.email : "");
      if (!email || !isMailbox(email)) {
        return json(res, 400, { error: "valid email address is required" });
      }
      if (typeof body.enabled !== "boolean") {
        return json(res, 400, { error: "enabled boolean is required" });
      }

      const imapIn = body.imap && typeof body.imap === "object" ? (body.imap as Record<string, unknown>) : null;
      const smtpIn = body.smtp && typeof body.smtp === "object" ? (body.smtp as Record<string, unknown>) : null;
      if (!imapIn || !smtpIn) {
        return json(res, 400, { error: "imap and smtp configuration objects are required" });
      }

      const imapHost = validateMailHost(imapIn.host);
      const imapPort = validatePort(imapIn.port, 993);
      const imapTls = validateTls(imapIn.tls);
      const imapUser = typeof imapIn.username === "string" ? imapIn.username.trim() : email;
      if (!imapHost || imapPort === null || !imapTls || !imapUser) {
        return json(res, 400, { error: "invalid imap configuration (host, port, tls, username)" });
      }

      const smtpHost = validateMailHost(smtpIn.host);
      const smtpPort = validatePort(smtpIn.port, 465);
      const smtpTls = validateTls(smtpIn.tls);
      const smtpUser = typeof smtpIn.username === "string" ? smtpIn.username.trim() : email;
      if (!smtpHost || smtpPort === null || !smtpTls || !smtpUser) {
        return json(res, 400, { error: "invalid smtp configuration (host, port, tls, username)" });
      }

      const existing = ctx.store.getMailAutoReplyRule(ownerId, email);
      const nowSec = Math.floor(Date.now() / 1000);

      let imapPassEnc = existing?.imapPassEnc ?? null;
      if (typeof imapIn.password === "string" && imapIn.password.length > 0) {
        imapPassEnc = svc.encryptPassword(ownerId, email, "imap", imapIn.password);
      }
      let smtpPassEnc = existing?.smtpPassEnc ?? null;
      if (typeof smtpIn.password === "string" && smtpIn.password.length > 0) {
        smtpPassEnc = svc.encryptPassword(ownerId, email, "smtp", smtpIn.password);
      }

      const enabledAt = body.enabled
        ? existing?.enabled && existing.enabledAt > 0
          ? existing.enabledAt
          : nowSec
        : 0;

      const startUtcParsed = parseNullableInt(body.startUtc);
      const endUtcParsed = parseNullableInt(body.endUtc);
      const startUtc = startUtcParsed === undefined ? (existing?.startUtc ?? null) : startUtcParsed;
      const endUtc = endUtcParsed === undefined ? (existing?.endUtc ?? null) : endUtcParsed;

      const cooldownRaw = typeof body.cooldownDays === "number" && Number.isFinite(body.cooldownDays)
        ? Math.floor(body.cooldownDays)
        : 7;
      const cooldownDays = Math.min(90, Math.max(1, cooldownRaw));

      let allowedContacts = existing?.allowedContacts ?? [];
      if (Array.isArray(body.allowedContacts)) {
        const dedup = new Set<string>();
        for (const item of body.allowedContacts) {
          if (typeof item !== "string") continue;
          const norm = normaliseAddress(item);
          if (isMailbox(norm)) dedup.add(norm);
        }
        allowedContacts = [...dedup];
      }

      const saved = {
        ownerId,
        email,
        displayName:
          typeof body.displayName === "string"
            ? body.displayName.replace(/[\r\n\0]+/g, " ").trim().slice(0, 120)
            : (existing?.displayName ?? ""),
        enabled: body.enabled,
        enabledAt,
        startUtc,
        endUtc,
        subject: typeof body.subject === "string" ? body.subject.replace(/[\r\n\0]+/g, " ").trim().slice(0, 300) : "",
        body: typeof body.body === "string" ? body.body.slice(0, 32_768) : "",
        cooldownDays,
        contactsOnly: Boolean(body.contactsOnly),
        allowedContacts,
        imapHost,
        imapPort,
        imapTls,
        imapUser,
        imapPassEnc,
        smtpHost,
        smtpPort,
        smtpTls,
        smtpUser,
        smtpPassEnc,
        lastPollAt: existing?.lastPollAt ?? null,
        lastError: existing?.lastError ?? null,
        updatedAt: nowSec,
      };
      ctx.store.upsertMailAutoReplyRule(saved);
      json(res, 200, ruleToDto(ctx.store, saved));
    });
    return true;
  }

  if (p === "/mail/auto-reply/reset-log" && req.method === "POST") {
    readRaw(req, res, 16 * 1024, (raw) => {
      let body: Record<string, unknown>;
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        return json(res, 400, { error: "bad json" });
      }
      const email = normaliseAddress(typeof body.email === "string" ? body.email : "");
      if (!email || !isMailbox(email)) {
        return json(res, 400, { error: "valid email address is required" });
      }
      const cleared = ctx.store.clearMailAutoReplyLog(ownerId, email);
      json(res, 200, { cleared });
    });
    return true;
  }

  json(res, 405, { error: "method not allowed" });
  return true;
}
