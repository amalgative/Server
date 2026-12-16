/**
 * `/auth/*` HTTP routes (Email OTP, Magic Link, OIDC SSO, session lifecycle).
 */

import { type IncomingMessage, type ServerResponse } from "node:http";
import type { AuthHttpResult } from "../auth.ts";
import { json, readBody, type HttpCtx } from "./httpUtils.ts";

export function sendAuthResult(res: ServerResponse, r: AuthHttpResult): void {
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

export function handleAuthHttp(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): void {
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
  if (req.method === "GET" && p === "/auth/sessions") {
    return sendAuthResult(res, ctx.auth.listOwnSessions(req.headers.authorization));
  }
  if (req.method === "POST" && p === "/auth/logout") {
    return sendAuthResult(res, ctx.auth.logout(req.headers.authorization));
  }
  if (req.method === "POST" && p === "/auth/logout-others") {
    return sendAuthResult(res, ctx.auth.logoutOtherSessions(req.headers.authorization));
  }
  return json(res, 404, { error: "not found" });
}
