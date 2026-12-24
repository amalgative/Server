/**
 * `/draft-spaces` HTTP routes for Amalgative Draft shared projects, checkpoints, and XREF assets.
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import { isAdminOperator, json, readBody, readPdfCapped, serviceDisabled, storageQuotaExceeded, type HttpCtx } from "./httpUtils.ts";

export function handleDraftSpaceHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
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
  if (!ctx.services.isEnabled("draft")) return serviceDisabled(res, "draft");
  const ds = ctx.draftSpaces;
  const authorization = req.headers.authorization;
  const send = (run: Promise<{ status: number; body: unknown }>) =>
    void run.then((r) => json(res, r.status, r.body)).catch(() => json(res, 500, { error: "internal" }));
  const cap = (ctx.config.maxPdfMb ?? 250) * 1024 * 1024;

  if (p === "/draft-spaces") {
    if (req.method !== "POST") return json(res, 405, { error: "method not allowed" });
    return readBody(req, res, (body) =>
      void ds
        .create(body, { admin: isAdminOperator(req, ctx) })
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
      const quotaErr = storageQuotaExceeded(ctx, Number(req.headers["content-length"]) || 0);
      if (quotaErr) return json(res, 413, { reason: quotaErr });
      const q = url.searchParams;
      return readPdfCapped(req, res, cap, (bytes, sha256) => {
        const postQuotaErr = storageQuotaExceeded(ctx, bytes.byteLength);
        if (postQuotaErr) return json(res, 413, { reason: postQuotaErr });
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
        );
      });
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
