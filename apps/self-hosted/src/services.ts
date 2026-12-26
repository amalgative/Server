/**
 * Live per-service toggle registry for self-hosted Amalgative Server.
 *
 * Resolution precedence:
 *   1. Host lock (`lockedOff`) — hard off (e.g., Mail Auto-Reply on multi-tenant Cloud).
 *   2. Admin toggle persisted in SQLite (`server_services`).
 *   3. Explicit environment variable (`AMED_ENABLE_*`, `AMED_PKI_RELAY`).
 *   4. Built-in default (all enabled except `pkiRelay`, which is opt-in off).
 */

import type { ServiceToggleRecord, SqliteStore } from "@amalgative/storage";
import type { SelfHostedConfig } from "./config.ts";

export const SERVICE_KEYS = [
  "redline",
  "draft",
  "sequence",
  "record",
  "mailDav",
  "mailShares",
  "mailAutoReply",
  "mcp",
  "pkiRelay",
] as const;

export type ServiceKey = (typeof SERVICE_KEYS)[number];
export type ServiceGroup = "apps" | "mail" | "platform";
export type ServiceSource = "default" | "env" | "admin" | "locked";

export interface ServiceDef {
  key: ServiceKey;
  label: string;
  shortLabel: string;
  group: ServiceGroup;
  description: string;
  endpoints: string;
  envVar: string;
  defaultEnabled: boolean;
}

export const SERVICE_DEFS: readonly ServiceDef[] = [
  {
    key: "redline",
    label: "Amalgative Redline",
    shortLabel: "Redline",
    group: "apps",
    description: "Huddles, Plan Rooms, markup rooms, and multi-signer envelopes.",
    endpoints: "/huddles, /d/*, /planrooms, /s/*, /sign-requests, /open/sign",
    envVar: "AMED_ENABLE_REDLINE",
    defaultEnabled: true,
  },
  {
    key: "draft",
    label: "Amalgative Draft",
    shortLabel: "Draft",
    group: "apps",
    description: "Shared CAD Draft Spaces, drawing branches, and asset uploads.",
    endpoints: "/draft-spaces, /uploads (draft-asset)",
    envVar: "AMED_ENABLE_DRAFT",
    defaultEnabled: true,
  },
  {
    key: "sequence",
    label: "Amalgative Sequence",
    shortLabel: "Sequence",
    group: "apps",
    description: "Schedule sheet rooms, workspace sheet summaries, and published sheet links.",
    endpoints: "/workspace/sheets, /p/*, WS sheet:*",
    envVar: "AMED_ENABLE_SEQUENCE",
    defaultEnabled: true,
  },
  {
    key: "record",
    label: "Amalgative Record",
    shortLabel: "Record",
    group: "apps",
    description: "Append-only event-log union sync, remote document/photo blob offload, and deep links.",
    endpoints: "/record/workspaces/:ws/events/sync, /record/workspaces/:ws/blobs/:id",
    envVar: "AMED_ENABLE_RECORD",
    defaultEnabled: true,
  },
  {
    key: "mailDav",
    label: "CalDAV & CardDAV Sync",
    shortLabel: "Mail DAV",
    group: "mail",
    description: "Read-only team calendar, directory contacts, and linked space picker for Mail.",
    endpoints: "/caldav/*, /carddav/*, /.well-known/{caldav,carddav}, /me/spaces",
    envVar: "AMED_ENABLE_MAIL_DAV",
    defaultEnabled: true,
  },
  {
    key: "mailShares",
    label: "Mail Large-File Shares",
    shortLabel: "Mail Shares",
    group: "mail",
    description: "Upload and serve expiring attachment share links created from Amalgative Mail.",
    endpoints: "/mail-shares/*, /uploads (mail-share)",
    envVar: "AMED_ENABLE_MAIL_SHARES",
    defaultEnabled: true,
  },
  {
    key: "mailAutoReply",
    label: "24/7 Mail Auto-Reply",
    shortLabel: "Auto-Reply",
    group: "mail",
    description: "Self-hosted RFC 3834 out-of-office IMAP poller and SMTP responder.",
    endpoints: "/mail/auto-reply, /mail/auto-reply/reset-log",
    envVar: "AMED_ENABLE_MAIL_AUTO_REPLY",
    defaultEnabled: true,
  },
  {
    key: "mcp",
    label: "Remote MCP Endpoint",
    shortLabel: "MCP",
    group: "platform",
    description: "Model Context Protocol JSON-RPC endpoint for AI agents and automations.",
    endpoints: "/mcp",
    envVar: "AMED_ENABLE_MCP",
    defaultEnabled: true,
  },
  {
    key: "pkiRelay",
    label: "Web PKI CORS Relay",
    shortLabel: "PKI Relay",
    group: "platform",
    description: "Opt-in SSRF-guarded relay for Web revocation, CRL, OCSP, AIA, and timestamping.",
    endpoints: "/pki/{tsa,ocsp,crl,aia}",
    envVar: "AMED_PKI_RELAY",
    defaultEnabled: false,
  },
] as const;

const SERVICE_DEF_BY_KEY = new Map<ServiceKey, ServiceDef>(SERVICE_DEFS.map((d) => [d.key, d]));

export function isServiceKey(value: unknown): value is ServiceKey {
  return typeof value === "string" && SERVICE_DEF_BY_KEY.has(value as ServiceKey);
}

export interface ServiceStatusEntry extends ServiceDef {
  enabled: boolean;
  source: ServiceSource;
  locked: boolean;
  lockReason: string | null;
  updatedAt: number | null;
  updatedBy: string | null;
}

export interface ServiceRegistryDeps {
  config: SelfHostedConfig;
  store: SqliteStore;
  lockedOff?: Partial<Record<ServiceKey, string>>;
  onChange?: (key: ServiceKey, enabled: boolean) => void;
  now?: () => number;
}

export interface ServiceRegistry {
  isEnabled(key: ServiceKey): boolean;
  isLocked(key: ServiceKey): string | null;
  snapshot(): Record<ServiceKey, boolean>;
  describe(): ServiceStatusEntry[];
  setEnabled(
    key: ServiceKey,
    enabled: boolean | null,
    actor: string,
  ): { ok: true; changed: boolean; enabled: boolean } | { ok: false; status: number; error: string };
}

export function createServiceRegistry(deps: ServiceRegistryDeps): ServiceRegistry {
  const { config, store, onChange } = deps;
  const lockedOff = deps.lockedOff ?? {};
  const nowFn = deps.now ?? (() => Date.now());
  const overrides = new Map<ServiceKey, ServiceToggleRecord>();

  for (const row of store.listServiceToggles()) {
    if (isServiceKey(row.key)) {
      overrides.set(row.key, row);
    }
  }

  const resolve = (key: ServiceKey): { enabled: boolean; source: ServiceSource; override: ServiceToggleRecord | null; lockReason: string | null } => {
    const def = SERVICE_DEF_BY_KEY.get(key)!;
    const lockReason = lockedOff[key] ?? null;
    if (lockReason) {
      return { enabled: false, source: "locked", override: overrides.get(key) ?? null, lockReason };
    }
    const ov = overrides.get(key);
    if (ov) {
      return { enabled: ov.enabled, source: "admin", override: ov, lockReason: null };
    }
    const envVal = config.serviceEnvOverrides?.[key];
    if (envVal !== undefined) {
      return { enabled: envVal, source: "env", override: null, lockReason: null };
    }
    // Preserve direct boolean config.pkiRelay=true passed by callers/tests without envOverrides.
    if (key === "pkiRelay" && config.pkiRelay) {
      return { enabled: true, source: "env", override: null, lockReason: null };
    }
    return { enabled: def.defaultEnabled, source: "default", override: null, lockReason: null };
  };

  return {
    isEnabled(key) {
      return resolve(key).enabled;
    },
    isLocked(key) {
      return lockedOff[key] ?? null;
    },
    snapshot() {
      const out = {} as Record<ServiceKey, boolean>;
      for (const key of SERVICE_KEYS) out[key] = resolve(key).enabled;
      return out;
    },
    describe() {
      return SERVICE_DEFS.map((def) => {
        const r = resolve(def.key);
        return {
          ...def,
          enabled: r.enabled,
          source: r.source,
          locked: r.lockReason !== null,
          lockReason: r.lockReason,
          updatedAt: r.override?.updatedAt ?? null,
          updatedBy: r.override?.updatedBy ?? null,
        };
      });
    },
    setEnabled(key, enabled, actor) {
      const lockReason = lockedOff[key];
      if (lockReason && enabled === true) {
        return { ok: false, status: 403, error: lockReason };
      }
      const before = resolve(key).enabled;
      if (enabled === null) {
        store.deleteServiceToggle(key);
        overrides.delete(key);
      } else {
        const at = nowFn();
        store.setServiceToggle(key, enabled, actor, at);
        overrides.set(key, { key, enabled, updatedAt: at, updatedBy: actor });
      }
      const after = resolve(key).enabled;
      const changed = before !== after;
      if (changed) onChange?.(key, after);
      return { ok: true, changed, enabled: after };
    },
  };
}
