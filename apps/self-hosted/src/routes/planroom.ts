/**
 * Every `/planrooms` route. CORS here is a deliberate exception for browser webviews.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { isAdminOperator, json, readBody, readPdfCapped, serviceDisabled, storageQuotaExceeded, type HttpCtx } from "./httpUtils.ts";

export function handlePlanroomHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
  const p = url.pathname;
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("vary", "origin");
  res.setHeader("access-control-expose-headers", "etag, x-planroom-version");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
      "access-control-allow-headers": "authorization, content-type, if-none-match",
      "access-control-max-age": "600",
      "content-length": "0",
    });
    return void res.end();
  }
  if (!ctx.services.isEnabled("redline")) return serviceDisabled(res, "redline");
  const pr = ctx.planrooms;
  const authorization = req.headers.authorization;
  const send = (run: Promise<{ status: number; body: unknown }>) =>
    void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
  const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;

  if (p === "/planrooms") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) => send(pr.create(body, { admin: isAdminOperator(req, ctx) })));
  }
  if (p === "/planrooms/join") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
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
    case "/huddles": return post((body) => pr.startHuddle({ planroomId, authorization, body }));
    case "/markup-sets/attach": return post(() => pr.reattach({ planroomId, authorization }));
    case "/files": {
      if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
      const quotaErr = storageQuotaExceeded(ctx, Number(req.headers["content-length"]) || 0);
      if (quotaErr) return json(res, 413, { reason: quotaErr });
      const q = url.searchParams;
      return readPdfCapped(req, res, cap, (bytes, sha256) => {
        const postQuotaErr = storageQuotaExceeded(ctx, bytes.byteLength);
        if (postQuotaErr) return json(res, 413, { reason: postQuotaErr });
        send(pr.addFile({ planroomId, folder: q.get("folder"), name: q.get("name"), claimedSha256: q.get("sha256"), note: q.get("note"), bytes, sha256, authorization }));
      });
    }
  }

  const ms = /^\/markup-sets\/(ms-[a-z2-7]{12})(\/delete)?$/.exec(rest);
  if (ms) {
    const setId = ms[1]!;
    if (ms[2]) return post(() => pr.removeMarkupSet({ planroomId, setId, authorization }));
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    return void pr.getMarkupSet({ planroomId, setId, authorization }).then((r) => {
      if (!r.json) return json(res, r.status, r.body);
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
        if (req.method !== "PUT") return json(res, 405, { error: "method not allowed" });
        const quotaErr = storageQuotaExceeded(ctx, Number(req.headers["content-length"]) || 0);
        if (quotaErr) return json(res, 413, { reason: quotaErr });
        const q = url.searchParams;
        return readPdfCapped(req, res, cap, (bytes, sha256) => {
          const postQuotaErr = storageQuotaExceeded(ctx, bytes.byteLength);
          if (postQuotaErr) return json(res, 413, { reason: postQuotaErr });
          void pr
            .checkin({ planroomId, fileId, claimedSha256: q.get("sha256"), note: q.get("note"), bytes, sha256, authorization })
            .then((r) => {
              if (r.status < 300) ctx.webhooks.emit({ actor: "planroom", action: "planroom.checkin", target: `${planroomId}/${fileId}` });
              json(res, r.status, r.body);
            })
            .catch(() => json(res, 500, { error: "internal" }));
        });
      }
    }
  }
  return json(res, 404, { error: "not found" });
}
