/**
 * Durable server audit log + SSRF-guarded HMAC-SHA256 outbound webhooks.
 */

import { createHmac, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { SqliteStore, WebhookRecord } from "@amalgative/storage";
import { isBlockedPkiHost } from "./pkiRelay.ts";

export const WEBHOOK_EVENTS = [
  "*",
  "huddle.finished",
  "planroom.checkin",
  "planroom.deleted",
  "draftspace.created",
  "draftspace.deleted",
  "draft.push",
  "draft.branch",
  "signrequest.created",
  "signrequest.updated",
  "signrequest.completed",
  "signrequest.deleted",
  "upload.aborted",
  "record.synced",
  "record.portal.opened",
  "record.portal.revoked",
  "mailshare.revoked",
  "auth.session.revoked",
  "link.revoked",
  "owner_token.created",
  "owner_token.revoked",
  "member.updated",
  "service.toggled",
  "backup.downloaded",
  "webhook.test",
] as const;

export interface SafeWebhook {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
}

export function safeWebhook(w: WebhookRecord): SafeWebhook {
  return {
    id: w.id,
    url: w.url,
    events: w.events,
    enabled: w.enabled,
    createdAt: w.createdAt,
    lastDeliveryAt: w.lastDeliveryAt,
    lastStatus: w.lastStatus,
    lastError: w.lastError,
  };
}

const isLoopback = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
};

export interface ServerDomainEvent {
  id: string;
  event: string;
  at: number;
  actor: string;
  target: string;
  detail: string;
}

export type ServerDomainEventListener = (event: ServerDomainEvent) => void;

export interface WebhookServiceDeps {
  store: SqliteStore;
  dev: boolean;
  now?: () => number;
  fetchFn?: typeof fetch;
  lookupFn?: (host: string) => Promise<{ address: string }[]>;
  onEvent?: ServerDomainEventListener;
}

export interface WebhookService {
  emit(ev: { actor: string; action: string; target: string; detail?: string }): void;
  createWebhook(body: unknown): Promise<{ status: number; body: unknown }>;
  listWebhooks(): SafeWebhook[];
  deleteWebhook(body: unknown): { status: number; body: unknown };
  sendTest(body: unknown): Promise<{ status: number; body: unknown }>;
  listAudit(opts?: { limit?: number; action?: string; beforeId?: number }): ReturnType<SqliteStore["listAudit"]>;
  shutdown(): void;
}

export function createWebhookService(deps: WebhookServiceDeps): WebhookService {
  const { store, dev } = deps;
  const nowFn = deps.now ?? (() => Date.now());
  const fetchFn = deps.fetchFn ?? fetch;
  const lookupFn = deps.lookupFn ?? ((host: string) => dnsLookup(host, { all: true }));
  let closed = false;
  const activeControllers = new Set<AbortController>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  async function validateTargetUrl(rawUrl: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    let u: URL;
    try {
      u = new URL(rawUrl.trim());
    } catch {
      return { ok: false, error: "invalid webhook URL" };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, error: "webhook URL must use http:// or https://" };
    }
    if (u.username || u.password) {
      return { ok: false, error: "webhook URL must not contain credentials" };
    }
    const devLoopbackAllowed = dev && isLoopback(u.hostname);
    if (!devLoopbackAllowed) {
      if (isBlockedPkiHost(u.hostname)) {
        return { ok: false, error: `blocked private or local webhook host: ${u.hostname}` };
      }
      if (isIP(u.hostname.replace(/^\[|\]$/g, "")) === 0) {
        try {
          const addrs = await lookupFn(u.hostname);
          if (addrs.length === 0 || addrs.some((a) => isBlockedPkiHost(a.address))) {
            return { ok: false, error: `webhook host resolves to a blocked address: ${u.hostname}` };
          }
        } catch {
          return { ok: false, error: `failed to resolve webhook host: ${u.hostname}` };
        }
      }
    }
    return { ok: true, url: u.toString() };
  }

  async function deliverOne(
    hook: WebhookRecord,
    event: { id: string; event: string; at: number; actor: string; target: string; detail: string },
  ): Promise<{ ok: boolean; status: number | null; error: string | null }> {
    const check = await validateTargetUrl(hook.url);
    if (!check.ok) {
      store.recordWebhookDelivery(hook.id, { at: nowFn(), status: null, error: check.error });
      return { ok: false, status: null, error: check.error };
    }

    const rawBody = JSON.stringify(event);
    const sig = createHmac("sha256", hook.secret).update(rawBody, "utf8").digest("hex");
    let lastStatus: number | null = null;
    let lastError: string | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (closed) return { ok: false, status: lastStatus, error: "server shutting down" };
      const ctrl = new AbortController();
      activeControllers.add(ctrl);
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      timer.unref?.();
      pendingTimers.add(timer);
      try {
        const res = await fetchFn(check.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-amalgative-event": event.event,
            "x-amalgative-delivery": event.id,
            "x-amalgative-signature-256": `sha256=${sig}`,
          },
          body: rawBody,
          redirect: "manual",
          signal: ctrl.signal,
        });
        lastStatus = res.status;
        if (res.status >= 300 && res.status < 400) {
          lastError = "webhook redirects are not permitted";
          break;
        }
        if (res.ok) {
          if (!closed) store.recordWebhookDelivery(hook.id, { at: nowFn(), status: res.status, error: null });
          return { ok: true, status: res.status, error: null };
        }
        lastError = `HTTP ${res.status}`;
      } catch (e) {
        lastError = e instanceof Error ? e.message : "delivery failed";
      } finally {
        clearTimeout(timer);
        pendingTimers.delete(timer);
        activeControllers.delete(ctrl);
      }
    }
    if (!closed) store.recordWebhookDelivery(hook.id, { at: nowFn(), status: lastStatus, error: lastError });
    return { ok: false, status: lastStatus, error: lastError };
  }

  function emit(ev: { actor: string; action: string; target: string; detail?: string }): void {
    if (closed) return;
    const at = nowFn();
    const detail = ev.detail ?? "";
    const auditId = store.appendAudit({ at, actor: ev.actor, action: ev.action, target: ev.target, detail });
    const deliveryId = `del-${auditId}-${randomBytes(4).toString("hex")}`;
    const payload: ServerDomainEvent = {
      id: deliveryId,
      event: ev.action,
      at,
      actor: ev.actor,
      target: ev.target,
      detail,
    };
    if (deps.onEvent) {
      try {
        deps.onEvent(payload);
      } catch {
        /* Listener errors must never disrupt server audit emission. */
      }
    }
    let hooks: WebhookRecord[];
    try {
      hooks = store.listWebhooks();
    } catch {
      return;
    }
    const matching = hooks.filter((h) => h.enabled && (h.events.includes("*") || h.events.includes(ev.action)));
    if (matching.length === 0) return;

    for (const hook of matching) {
      void deliverOne(hook, payload).catch(() => {});
    }
  }

  async function createWebhook(body: unknown): Promise<{ status: number; body: unknown }> {
    const b = body && typeof body === "object" ? (body as { url?: unknown; events?: unknown }) : {};
    if (typeof b.url !== "string" || !b.url.trim()) {
      return { status: 400, body: { error: "url is required" } };
    }
    const check = await validateTargetUrl(b.url);
    if (!check.ok) return { status: 400, body: { error: check.error } };

    let events = ["*"];
    if (Array.isArray(b.events)) {
      const cleaned = b.events.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
      if (cleaned.length > 0) events = cleaned;
    }
    const id = `wh-${randomBytes(8).toString("hex")}`;
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    const row: WebhookRecord = {
      id,
      url: check.url,
      secret,
      events,
      enabled: true,
      createdAt: nowFn(),
      lastDeliveryAt: null,
      lastStatus: null,
      lastError: null,
    };
    store.createWebhook(row);
    return { status: 201, body: { webhook: safeWebhook(row), secret } };
  }

  function listWebhooks(): SafeWebhook[] {
    return store.listWebhooks().map(safeWebhook);
  }

  function deleteWebhook(body: unknown): { status: number; body: unknown } {
    const b = body && typeof body === "object" ? (body as { id?: unknown }) : {};
    const id = typeof b.id === "string" ? b.id.trim() : "";
    if (!id) return { status: 400, body: { error: "id is required" } };
    const removed = store.deleteWebhook(id);
    return removed ? { status: 200, body: { ok: true, id } } : { status: 404, body: { error: "webhook not found" } };
  }

  async function sendTest(body: unknown): Promise<{ status: number; body: unknown }> {
    const b = body && typeof body === "object" ? (body as { id?: unknown }) : {};
    const id = typeof b.id === "string" ? b.id.trim() : "";
    if (!id) return { status: 400, body: { error: "id is required" } };
    const hook = store.getWebhook(id);
    if (!hook) return { status: 404, body: { error: "webhook not found" } };
    const at = nowFn();
    const res = await deliverOne(hook, {
      id: `test-${randomBytes(6).toString("hex")}`,
      event: "webhook.test",
      at,
      actor: "admin",
      target: hook.id,
      detail: "test webhook delivery from Amalgative Server",
    });
    return { status: res.ok ? 200 : 502, body: res };
  }

  function listAudit(opts?: { limit?: number; action?: string; beforeId?: number }) {
    return store.listAudit(opts);
  }

  function shutdown(): void {
    closed = true;
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    for (const c of activeControllers) c.abort();
    activeControllers.clear();
  }

  return {
    emit,
    createWebhook,
    listWebhooks,
    deleteWebhook,
    sendTest,
    listAudit,
    shutdown,
  };
}
