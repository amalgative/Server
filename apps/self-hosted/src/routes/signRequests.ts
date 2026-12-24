/**
 * Self-hosted multi-signer envelope routes (Redline 0.9.23+ SignatureRequestEnvelope).
 *
 *   POST   /sign-requests              create an envelope (returns manageKey + per-signer tokens)
 *   GET    /sign-requests              list envelopes (admin only)
 *   GET    /sign-requests/:id          fetch envelope & nextEligibleSignerIds
 *   POST   /sign-requests/:id/events   record viewed/signed/declined event (monotonic + turn-enforced)
 *   DELETE /sign-requests/:id          delete envelope (manageKey or admin only)
 *   GET    /open/sign                  self-contained HTML handoff page for Redline desktop/web
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hashSecret } from "@amalgative/protocol";
import { buildAmalgativeHeaders, mayMail } from "../mail.ts";
import { HTML_SECURITY_HEADERS, isAdmin, isAdminOperator, json, readBody, serviceDisabled, type HttpCtx } from "./httpUtils.ts";

export type SignerAction = "viewed" | "signed" | "declined";
export type SignerStatus = "pending" | SignerAction;
export type RoutingOrder = "sequential" | "parallel";

export interface SigReqSigner {
  id: string;
  order: number;
  name: string;
  email: string;
  role: string;
  status: SignerStatus;
  updatedAt?: number;
}

export interface SigReqFieldAssignment {
  fieldName: string;
  signerId: string;
}

export interface SigReqAuditEvent {
  at: number;
  signerId: string;
  signerName: string;
  action: "created" | SignerAction;
  note?: string;
}

export interface SignatureRequestEnvelope {
  schemaVersion: 1;
  id: string;
  title: string;
  documentName: string;
  documentSha256: string;
  createdAt: number;
  createdBy: string;
  routingOrder: RoutingOrder;
  signers: SigReqSigner[];
  fieldAssignments: SigReqFieldAssignment[];
  events: SigReqAuditEvent[];
  status: "draft" | "sent" | "completed";
  server?: string;
  planroomCode?: string;
  fileId?: string;
  shareUrl?: string;
  signedSha256?: string;
}

interface SignRequestMeta {
  signerTokenHashes: Record<string, string>;
  sendInvites: boolean;
}

const STATUS_RANK: Record<SignerStatus, number> = {
  pending: 0,
  viewed: 1,
  signed: 2,
  declined: 2,
};

function safeEqHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function nextEligibleSigners(env: SignatureRequestEnvelope): SigReqSigner[] {
  const ordered = [...env.signers].sort((a, b) => a.order - b.order);
  if (env.routingOrder === "parallel") {
    return ordered.filter((s) => s.status !== "signed" && s.status !== "declined");
  }
  const firstPending = ordered.find((s) => s.status !== "signed" && s.status !== "declined");
  return firstPending ? [firstPending] : [];
}

function parseMeta(raw: string | undefined): SignRequestMeta {
  try {
    const parsed = JSON.parse(raw || "{}") as Partial<SignRequestMeta>;
    return {
      signerTokenHashes:
        parsed.signerTokenHashes && typeof parsed.signerTokenHashes === "object" ? parsed.signerTokenHashes : {},
      sendInvites: parsed.sendInvites === true,
    };
  } catch {
    return { signerTokenHashes: {}, sendInvites: false };
  }
}

function serverBaseUrl(req: IncomingMessage, ctx: HttpCtx): string {
  const scheme = ctx.runtime.useTls ? "https" : "http";
  const reqHost =
    typeof req.headers.host === "string" && req.headers.host.trim() ? req.headers.host.trim() : `localhost:${ctx.runtime.port}`;
  return (ctx.config.publicUrl || `${scheme}://${reqHost}`).replace(/\/+$/, "");
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function bearerToken(req: IncomingMessage): string {
  const raw = req.headers.authorization;
  if (typeof raw !== "string") return "";
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1]!.trim() : "";
}

function canCreate(req: IncomingMessage, body: Record<string, unknown>, ctx: HttpCtx): boolean {
  if (isAdminOperator(req, ctx) || isAdmin(req, ctx)) return true;
  const tok = bearerToken(req);
  if (tok && ctx.auth.verifySession(tok).kind === "valid") return true;
  const hostCode = ctx.config.hostCode?.trim();
  if (!hostCode) return true; // open LAN mode when hostCode unset
  const provided =
    (typeof body.hostCode === "string" ? body.hostCode.trim() : "") ||
    (typeof req.headers["x-host-code"] === "string" ? req.headers["x-host-code"].trim() : "");
  return Boolean(provided) && safeEqHex(hashSecret(provided), hashSecret(hostCode));
}

async function mailSignerInvite(
  ctx: HttpCtx,
  env: SignatureRequestEnvelope,
  signer: SigReqSigner,
  signerUrl: string,
): Promise<{ sent: boolean; reason?: string }> {
  if (!ctx.mailer.enabled || !ctx.config.publicUrl) {
    return { sent: false, reason: "mail-off" };
  }
  const permit = mayMail(signer.email, "invite", {
    hostEmail: env.createdBy,
    invites: env.signers.map((s) => ({ email: s.email })),
    verifiedAttendees: [],
  });
  if (!permit.ok) return { sent: false, reason: permit.reason };
  const subject = `Signature requested: ${env.title}`;
  const text = [
    `${env.createdBy} requested your signature on "${env.documentName}".`,
    "",
    `Envelope: ${env.title} (${env.id})`,
    `Role: ${signer.role}`,
    `Routing: ${env.routingOrder}`,
    "",
    `Open to review and sign:`,
    signerUrl,
  ].join("\n");
  const serverBase = (() => {
    try {
      return new URL(signerUrl).origin;
    } catch {
      return "";
    }
  })();
  const openUri = `amalgative://open?${new URLSearchParams({
    ...(serverBase ? { server: serverBase } : {}),
    kind: "sign_request",
    id: env.id,
  }).toString()}`;
  const res = await ctx.mailer.send({
    permit: permit.permit,
    mail: {
      kind: "invite",
      subject,
      text,
      headers: buildAmalgativeHeaders({
        kind: "sign_request",
        serverUrl: serverBase || null,
        openUri,
        resourceId: env.id,
      }),
    },
  });
  return res.ok ? { sent: true } : { sent: false, reason: res.reason };
}

function renderOpenSignHtml(opts: {
  reqId: string;
  signer: string;
  code: string;
  fileId: string;
  baseUrl: string;
  envelope: SignatureRequestEnvelope | null;
}): string {
  const qs = new URLSearchParams();
  qs.set("server", opts.baseUrl);
  if (opts.reqId) qs.set("reqId", opts.reqId);
  if (opts.signer) qs.set("signer", opts.signer);
  if (opts.code) qs.set("code", opts.code);
  if (opts.fileId) qs.set("fileId", opts.fileId);
  const appUrl = `amalgative-redline://sign?${qs.toString()}`;
  const webUrl = `https://redline.amalgative.com/open/sign?${qs.toString()}`;
  const env = opts.envelope;
  const rows = env
    ? env.signers
        .map(
          (s) =>
            `<tr><td>${s.order}</td><td>${escHtml(s.name)}</td><td>${escHtml(s.role)}</td><td><span class="pill ${escHtml(s.status)}">${escHtml(s.status)}</span></td></tr>`,
        )
        .join("")
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signature Request — Amalgative Redline</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0f1013; color: #e6e8ec; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .card { width: 100%; max-width: 560px; background: #16181d; border: 1px solid #2a2e37; border-radius: 6px; padding: 24px; }
  h1 { margin: 0 0 6px; font-size: 18px; }
  .muted { color: #9aa0ab; font-size: 13px; margin: 0 0 18px; }
  .btns { display: flex; gap: 10px; flex-wrap: wrap; margin: 18px 0 6px; }
  a.btn { display: inline-block; padding: 9px 14px; border-radius: 4px; text-decoration: none; font-weight: 600; font-size: 13px; border: 1px solid #373c48; color: #e6e8ec; background: #1c1f26; }
  a.btn.primary { background: #38bdf8; border-color: #38bdf8; color: #06131c; }
  table { width: 100%; border-collapse: collapse; margin-top: 14px; font-size: 12px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #2a2e37; }
  th { color: #9aa0ab; font-weight: 600; }
  .pill { padding: 2px 7px; border-radius: 99px; font-size: 11px; font-weight: 600; background: #262a33; color: #e6e8ec; }
  .pill.signed { background: rgba(34,197,94,.2); color: #86efac; }
  .pill.declined { background: rgba(255,92,92,.2); color: #fca5a5; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #cbd5e1; }
</style>
</head>
<body>
  <div class="card">
    <h1>${env ? escHtml(env.title) : "Signature Request"}</h1>
    <p class="muted">${
      env
        ? `${escHtml(env.documentName)} &middot; Requested by ${escHtml(env.createdBy)} &middot; Status: <strong>${escHtml(env.status)}</strong>`
        : opts.reqId
          ? `Envelope <code>${escHtml(opts.reqId)}</code> was not found on this server.`
          : "Open this link in Amalgative Redline desktop or web to review and sign."
    }</p>
    ${
      env
        ? `<table><thead><tr><th>#</th><th>Signer</th><th>Role</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
        : ""
    }
    <div class="btns">
      <a class="btn primary" href="${escHtml(appUrl)}">Open in Redline Desktop</a>
      <a class="btn" href="${escHtml(webUrl)}">Open in Redline Web</a>
    </div>
  </div>
</body>
</html>`;
}

export function handleSignRequests(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): boolean {
  const p = url.pathname;
  if (p !== "/sign-requests" && !p.startsWith("/sign-requests/") && p !== "/open/sign") {
    return false;
  }

  if (req.method !== "OPTIONS" && !ctx.services.isEnabled("redline")) {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("vary", "origin");
    serviceDisabled(res, "redline");
    return true;
  }

  if (p === "/open/sign" && req.method === "GET") {
    const reqId = (url.searchParams.get("reqId") || "").trim();
    const signer = (url.searchParams.get("signer") || "").trim();
    const code = (url.searchParams.get("code") || "").trim();
    const fileId = (url.searchParams.get("fileId") || "").trim();
    const row = reqId ? ctx.store.getSignRequest(reqId) : null;
    const envelope = row ? (JSON.parse(row.envelopeJson) as SignatureRequestEnvelope) : null;
    const html = renderOpenSignHtml({ reqId, signer, code, fileId, baseUrl: serverBaseUrl(req, ctx), envelope });
    res.writeHead(200, HTML_SECURITY_HEADERS);
    res.end(html);
    return true;
  }

  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, x-host-code, x-manage-key, x-signer-token",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    res.end();
    return true;
  }

  if (p === "/sign-requests") {
    if (req.method === "GET") {
      if (!isAdmin(req, ctx) && !isAdminOperator(req, ctx)) {
        json(res, 401, { error: "unauthorized" });
        return true;
      }
      const rows = ctx.store.listSignRequests(200);
      const requests = rows.map((r) => JSON.parse(r.envelopeJson) as SignatureRequestEnvelope);
      json(res, 200, { requests });
      return true;
    }

    if (req.method === "POST") {
      readBody(req, res, async (rawBody) => {
        try {
          const body = rawBody as Record<string, unknown>;
          if (!canCreate(req, body, ctx)) {
            json(res, 403, { error: "host code, session token, or admin bearer required" });
            return;
          }
          const title = typeof body.title === "string" ? body.title.trim() : "";
          const documentName = typeof body.documentName === "string" ? body.documentName.trim() : "";
          const rawSha = typeof body.documentSha256 === "string" ? body.documentSha256.trim().toLowerCase() : "";
          const documentSha256 = rawSha || "0".repeat(64);
          const createdBy = typeof body.createdBy === "string" ? body.createdBy.trim() : "";
          const routingOrder: RoutingOrder = body.routingOrder === "parallel" ? "parallel" : "sequential";
          const rawSigners = Array.isArray(body.signers) ? body.signers : [];

          if (!title || title.length > 200) return void json(res, 400, { error: "title (1-200 chars) required" });
          if (!documentName || documentName.length > 260) return void json(res, 400, { error: "documentName required" });
          if (!/^[0-9a-f]{64}$/.test(documentSha256)) {
            return void json(res, 400, { error: "documentSha256 must be 64 hex chars" });
          }
          if (!createdBy || createdBy.length > 200) return void json(res, 400, { error: "createdBy required" });
          if (rawSigners.length < 1 || rawSigners.length > 50) {
            return void json(res, 400, { error: "signers must contain 1-50 entries" });
          }

          const now = Date.now();
          const id = `sr_${randomBytes(6).toString("hex")}`;
          const manageKey = `srm_${randomBytes(18).toString("base64url")}`;
          const baseUrl = serverBaseUrl(req, ctx);
          const planroomCode = typeof body.planroomCode === "string" && body.planroomCode.trim() ? body.planroomCode.trim() : undefined;
          const fileId = typeof body.fileId === "string" && body.fileId.trim() ? body.fileId.trim() : undefined;

          const signers: SigReqSigner[] = [];
          const signerTokens: Record<string, string> = {};
          const signerTokenHashes: Record<string, string> = {};
          const signerUrls: Record<string, string> = {};

          for (let i = 0; i < rawSigners.length; i++) {
            const s = rawSigners[i] as Record<string, unknown>;
            const name = typeof s?.name === "string" ? s.name.trim() : "";
            const email = typeof s?.email === "string" ? s.email.trim().toLowerCase() : "";
            const role = typeof s?.role === "string" && s.role.trim() ? s.role.trim() : "Signer";
            if (!name || !email || !email.includes("@")) {
              return void json(res, 400, { error: `signer[${i}] requires valid name and email` });
            }
            const sid =
              typeof s.id === "string" && s.id.trim() ? s.id.trim() : `sig-${i + 1}-${randomBytes(3).toString("hex")}`;
            const rawTok = `srs_${randomBytes(16).toString("base64url")}`;
            signerTokens[sid] = rawTok;
            signerTokenHashes[sid] = hashSecret(rawTok);
            signers.push({ id: sid, order: i + 1, name, email, role, status: "pending" });

            const uQs = new URLSearchParams({ reqId: id, signer: email, token: rawTok });
            if (planroomCode) uQs.set("code", planroomCode);
            if (fileId) uQs.set("fileId", fileId);
            signerUrls[sid] = `${baseUrl}/open/sign?${uQs.toString()}`;
          }

          const fieldAssignments: SigReqFieldAssignment[] = Array.isArray(body.fieldAssignments)
            ? body.fieldAssignments
                .filter(
                  (f): f is SigReqFieldAssignment =>
                    Boolean(f) && typeof (f as SigReqFieldAssignment).fieldName === "string" && typeof (f as SigReqFieldAssignment).signerId === "string",
                )
                .map((f) => ({ fieldName: f.fieldName, signerId: f.signerId }))
            : [];

          const shareQs = new URLSearchParams({ reqId: id });
          if (planroomCode) shareQs.set("code", planroomCode);
          if (fileId) shareQs.set("fileId", fileId);
          const shareUrl = `${baseUrl}/open/sign?${shareQs.toString()}`;

          const envelope: SignatureRequestEnvelope = {
            schemaVersion: 1,
            id,
            title,
            documentName,
            documentSha256,
            createdAt: now,
            createdBy,
            routingOrder,
            signers,
            fieldAssignments,
            events: [
              {
                at: now,
                signerId: "sender",
                signerName: createdBy,
                action: "created",
                note: `${signers.length} signer${signers.length === 1 ? "" : "s"} (${routingOrder})`,
              },
            ],
            status: "sent",
            server: baseUrl,
            ...(planroomCode ? { planroomCode } : {}),
            ...(fileId ? { fileId } : {}),
            shareUrl,
          };

          const sendInvites = body.sendInvites === true;
          ctx.store.saveSignRequest({
            id,
            ownerKeyHash: hashSecret(manageKey),
            envelopeJson: JSON.stringify(envelope),
            metaJson: JSON.stringify({ signerTokenHashes, sendInvites } satisfies SignRequestMeta),
            status: envelope.status,
            createdAt: now,
            updatedAt: now,
          });

          ctx.store.appendAudit({
            at: now,
            actor: createdBy,
            action: "signrequest.created",
            target: id,
            detail: `${title} (${signers.length} signers, ${routingOrder})`,
          });
          ctx.webhooks.emit({
            actor: createdBy,
            action: "signrequest.created",
            target: id,
            detail: title,
          });

          const mailResults: Record<string, { sent: boolean; reason?: string }> = {};
          if (sendInvites) {
            for (const s of nextEligibleSigners(envelope)) {
              mailResults[s.id] = await mailSignerInvite(ctx, envelope, s, signerUrls[s.id]!);
            }
          }

          json(res, 201, {
            envelope,
            manageKey,
            shareUrl,
            signerTokens,
            signerUrls,
            ...(sendInvites ? { mailResults } : {}),
          });
        } catch {
          json(res, 500, { error: "internal" });
        }
      });
      return true;
    }

    json(res, 405, { error: "method not allowed" });
    return true;
  }

  const getOrDel = /^\/sign-requests\/([^/]+)$/.exec(p);
  if (getOrDel) {
    const id = decodeURIComponent(getOrDel[1]!);
    if (req.method === "GET") {
      const row = ctx.store.getSignRequest(id);
      if (!row) {
        json(res, 404, { error: "signature request not found" });
        return true;
      }
      const envelope = JSON.parse(row.envelopeJson) as SignatureRequestEnvelope;
      json(res, 200, {
        envelope,
        nextEligibleSignerIds: nextEligibleSigners(envelope).map((s) => s.id),
      });
      return true;
    }
    if (req.method === "DELETE") {
      const headerKey = typeof req.headers["x-manage-key"] === "string" ? req.headers["x-manage-key"].trim() : "";
      const row = ctx.store.getSignRequest(id);
      if (!row) {
        json(res, 404, { error: "signature request not found" });
        return true;
      }
      const adminOk = isAdmin(req, ctx) || isAdminOperator(req, ctx);
      if (adminOk || (headerKey && safeEqHex(hashSecret(headerKey), row.ownerKeyHash))) {
        ctx.store.deleteSignRequest(id);
        ctx.store.appendAudit({ at: Date.now(), actor: adminOk ? "admin" : "owner", action: "signrequest.deleted", target: id, detail: "deleted" });
        ctx.webhooks.emit({ actor: adminOk ? "admin" : "manage-key", action: "signrequest.deleted", target: id });
        json(res, 200, { ok: true });
        return true;
      }
      readBody(req, res, (rawBody) => {
        const body = rawBody as Record<string, unknown>;
        const mk = typeof body.manageKey === "string" ? body.manageKey.trim() : "";
        if (!mk || !safeEqHex(hashSecret(mk), row.ownerKeyHash)) {
          return void json(res, 403, { error: "manageKey or admin bearer required" });
        }
        ctx.store.deleteSignRequest(id);
        ctx.store.appendAudit({ at: Date.now(), actor: "owner", action: "signrequest.deleted", target: id, detail: "deleted" });
        ctx.webhooks.emit({ actor: "manage-key", action: "signrequest.deleted", target: id });
        json(res, 200, { ok: true });
      });
      return true;
    }
    json(res, 405, { error: "method not allowed" });
    return true;
  }

  const eventsMatch = /^\/sign-requests\/([^/]+)\/events$/.exec(p);
  if (eventsMatch && req.method === "POST") {
    const id = decodeURIComponent(eventsMatch[1]!);
    readBody(req, res, async (rawBody) => {
      try {
        const row = ctx.store.getSignRequest(id);
        if (!row) return void json(res, 404, { error: "signature request not found" });
        const body = rawBody as Record<string, unknown>;
        const signerId = typeof body.signerId === "string" ? body.signerId.trim() : "";
        const action = body.action as SignerAction;
        if (!signerId || (action !== "viewed" && action !== "signed" && action !== "declined")) {
          return void json(res, 400, { error: "signerId and valid action (viewed|signed|declined) required" });
        }

        const envelope = JSON.parse(row.envelopeJson) as SignatureRequestEnvelope;
        const meta = parseMeta(row.metaJson);
        const target = envelope.signers.find((s) => s.id === signerId);
        if (!target) return void json(res, 404, { error: "signer not found in envelope" });

        const adminOk = isAdmin(req, ctx) || isAdminOperator(req, ctx);
        const manageKey =
          (typeof body.manageKey === "string" ? body.manageKey.trim() : "") ||
          (typeof req.headers["x-manage-key"] === "string" ? req.headers["x-manage-key"].trim() : "");
        const signerToken =
          (typeof body.token === "string" ? body.token.trim() : "") ||
          (typeof req.headers["x-signer-token"] === "string" ? req.headers["x-signer-token"].trim() : "");
        const ownerOk = Boolean(manageKey) && safeEqHex(hashSecret(manageKey), row.ownerKeyHash);
        const expectedSignerHash = meta.signerTokenHashes[signerId] ?? "";
        const signerOk = Boolean(signerToken && expectedSignerHash) && safeEqHex(hashSecret(signerToken), expectedSignerHash);

        if (!adminOk && !ownerOk && !signerOk) {
          return void json(res, 403, { error: "valid signer token, manageKey, or admin bearer required" });
        }

        // Sequential routing turn enforcement
        if (envelope.routingOrder === "sequential") {
          const eligible = nextEligibleSigners(envelope);
          if (!eligible.some((s) => s.id === signerId)) {
            return void json(res, 409, {
              error: "not_current_signer",
              nextEligibleSignerIds: eligible.map((s) => s.id),
            });
          }
        }

        // Monotonic status progression guard
        if (STATUS_RANK[action] < STATUS_RANK[target.status]) {
          return void json(res, 409, {
            error: "status_regression",
            currentStatus: target.status,
          });
        }

        const now = Date.now();
        const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : undefined;
        const signedSha256 =
          typeof body.signedSha256 === "string" && /^[0-9a-f]{64}$/i.test(body.signedSha256.trim())
            ? body.signedSha256.trim().toLowerCase()
            : undefined;

        const nextSigners = envelope.signers.map((s) =>
          s.id === signerId ? { ...s, status: action, updatedAt: now } : s,
        );
        const nextEvents: SigReqAuditEvent[] = [
          ...envelope.events,
          { at: now, signerId: target.id, signerName: target.name, action, ...(note ? { note } : {}) },
        ];
        const allSigned = nextSigners.length > 0 && nextSigners.every((s) => s.status === "signed");
        const nextEnv: SignatureRequestEnvelope = {
          ...envelope,
          signers: nextSigners,
          events: nextEvents,
          status: allSigned ? "completed" : "sent",
          ...(signedSha256 ? { signedSha256 } : {}),
        };

        ctx.store.saveSignRequest({
          id: row.id,
          ownerKeyHash: row.ownerKeyHash,
          envelopeJson: JSON.stringify(nextEnv),
          metaJson: row.metaJson,
          status: nextEnv.status,
          createdAt: row.createdAt,
          updatedAt: now,
        });

        const auditAction = allSigned ? "signrequest.completed" : "signrequest.updated";
        ctx.store.appendAudit({
          at: now,
          actor: target.email,
          action: auditAction,
          target: id,
          detail: `${target.name} ${action}`,
        });
        ctx.webhooks.emit({
          actor: target.email,
          action: auditAction,
          target: id,
          detail: `${target.name} ${action}`,
        });

        const nextEligible = nextEligibleSigners(nextEnv);
        if (meta.sendInvites && envelope.routingOrder === "sequential" && (action === "signed" || action === "declined")) {
          const baseUrl = serverBaseUrl(req, ctx);
          for (const ns of nextEligible) {
            const uQs = new URLSearchParams({ reqId: id, signer: ns.email });
            if (nextEnv.planroomCode) uQs.set("code", nextEnv.planroomCode);
            if (nextEnv.fileId) uQs.set("fileId", nextEnv.fileId);
            await mailSignerInvite(ctx, nextEnv, ns, `${baseUrl}/open/sign?${uQs.toString()}`).catch(() => {});
          }
        }

        json(res, 200, {
          envelope: nextEnv,
          nextEligibleSignerIds: nextEligible.map((s) => s.id),
        });
      } catch {
        json(res, 500, { error: "internal" });
      }
    });
    return true;
  }

  return false;
}
