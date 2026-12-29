/**
 * Cross-app deep-link handoff page (`GET /open/resource`).
 *
 * Accepts `?kind=(planroom|huddle|draft_space|sequence_room)&id=...&code=...&label=...`
 * and renders a self-contained HTML launcher pointing to both the universal
 * `amalgative://open` URI and the app-specific desktop protocol scheme.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HTML_SECURITY_HEADERS, type HttpCtx } from "./httpUtils.ts";

export type OpenResourceKind = "planroom" | "huddle" | "draft_space" | "sequence_room" | "sign_request" | "mail_thread" | "record_job" | "record_workspace";

const KIND_META: Record<OpenResourceKind, { app: string; scheme: string; label: string }> = {
  planroom: { app: "Amalgative Redline", scheme: "amalgative-redline://open", label: "Plan Room" },
  huddle: { app: "Amalgative Redline", scheme: "amalgative-redline://open", label: "Huddle" },
  draft_space: { app: "Amalgative Draft", scheme: "amalgative-draft://open", label: "Draft Space" },
  sequence_room: { app: "Amalgative Sequence", scheme: "amalgative-sequence://open", label: "Sequence Schedule" },
  sign_request: { app: "Amalgative Redline", scheme: "amalgative-redline://sign", label: "Signing Request" },
  mail_thread: { app: "Amalgative Mail", scheme: "amalgative-mail://open", label: "Email Thread" },
  record_job: { app: "Amalgative Record", scheme: "amalgative-record://open", label: "Record Job" },
  record_workspace: { app: "Amalgative Record", scheme: "amalgative-record://open", label: "Record Workspace" },
};

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function serverBaseUrl(req: IncomingMessage, ctx: HttpCtx): string {
  const scheme = ctx.runtime.useTls ? "https" : "http";
  const reqHost =
    typeof req.headers.host === "string" && req.headers.host.trim() ? req.headers.host.trim() : `localhost:${ctx.runtime.port}`;
  return (ctx.config.publicUrl || `${scheme}://${reqHost}`).replace(/\/+$/, "");
}

export function buildDeepLinkUris(opts: {
  baseUrl: string;
  kind: OpenResourceKind;
  id: string;
  code?: string;
}): { universalUri: string; appUri: string; appName: string; kindLabel: string } {
  const qs = new URLSearchParams({
    server: opts.baseUrl,
    kind: opts.kind,
    id: opts.id,
  });
  if (opts.code) qs.set("code", opts.code);
  const meta = KIND_META[opts.kind];
  return {
    universalUri: `amalgative://open?${qs.toString()}`,
    appUri: `${meta.scheme}?${qs.toString()}`,
    appName: meta.app,
    kindLabel: meta.label,
  };
}

export function handleOpenResource(req: IncomingMessage, res: ServerResponse, url: URL, ctx: HttpCtx): boolean {
  if (url.pathname !== "/open/resource" || req.method !== "GET") return false;
  const rawKind = (url.searchParams.get("kind") || "").trim();
  const id = (url.searchParams.get("id") || "").trim();
  const code = (url.searchParams.get("code") || "").trim();
  const label = (url.searchParams.get("label") || "").trim();

  if (!(rawKind in KIND_META) || !id) {
    res.writeHead(400, HTML_SECURITY_HEADERS);
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invalid resource link</title></head><body style="background:#0f1013;color:#e6e8ec;font-family:sans-serif;padding:32px"><h1>Invalid deep link</h1><p>Required query parameters: <code>kind</code> (planroom, huddle, draft_space, sequence_room, sign_request, mail_thread, record_job, or record_workspace) and <code>id</code>.</p></body></html>`);
    return true;
  }

  const kind = rawKind as OpenResourceKind;
  const baseUrl = serverBaseUrl(req, ctx);
  const uris = buildDeepLinkUris({ baseUrl, kind, id, ...(code ? { code } : {}) });
  const heading = label || `${uris.kindLabel}: ${id}`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(heading)} — ${escHtml(uris.appName)}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: #0f1013; color: #e6e8ec; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .card { width: 100%; max-width: 560px; background: #16181d; border: 1px solid #2a2e37; border-radius: 6px; padding: 24px; }
  h1 { margin: 0 0 6px; font-size: 18px; }
  .muted { color: #9aa0ab; font-size: 13px; margin: 0 0 18px; }
  .btns { display: flex; gap: 10px; flex-wrap: wrap; margin: 18px 0 14px; }
  a.btn, button.btn { display: inline-block; padding: 9px 14px; border-radius: 4px; text-decoration: none; font-weight: 600; font-size: 13px; border: 1px solid #373c48; color: #e6e8ec; background: #1c1f26; cursor: pointer; }
  a.btn.primary { background: #38bdf8; border-color: #38bdf8; color: #06131c; }
  pre { margin: 8px 0 0; padding: 10px 12px; border-radius: 4px; background: #0b0c0f; border: 1px solid #2a2e37; color: #cbd5e1; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-x: auto; white-space: pre-wrap; word-break: break-all; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escHtml(heading)}</h1>
    <p class="muted">${escHtml(uris.appName)} &middot; ${escHtml(uris.kindLabel)} &middot; <code>${escHtml(id)}</code></p>
    <div class="btns">
      <a class="btn primary" href="${escHtml(uris.universalUri)}">Open in Desktop App</a>
      <a class="btn" href="${escHtml(uris.appUri)}">Open in ${escHtml(uris.appName)}</a>
    </div>
    <div class="muted" style="margin-bottom:4px">Universal deep-link URI:</div>
    <pre id="uriBox">${escHtml(uris.universalUri)}</pre>
  </div>
</body>
</html>`;

  res.writeHead(200, HTML_SECURITY_HEADERS);
  res.end(html);
  return true;
}
