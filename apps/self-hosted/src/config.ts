/** Self-hosted server config, all from env (12-factor). Defaults suit a LAN host. */
export interface SelfHostedConfig {
  host: string;
  port: number;
  /** Directory for the SQLite room DB + embedded PDFs. */
  dataDir: string;
  /** Optional legacy license key field (not required under Apache-2.0). */
  licenseKey: string | undefined;
  /** Optional legacy license public key field (not required under Apache-2.0). */
  licensePubKey: string | undefined;
  /** Optional dev convenience flag (no key check required either way). */
  dev: boolean;
  /** Server-wide join code required from every client (empty = open on the LAN). */
  joinCode: string;
  /** Bearer token for the admin HTTP API (per-room code creation). */
  adminToken: string;
  /** Cap on concurrently-live rooms (0 = unlimited). */
  maxRooms: number;
  /** Per-room membership cap. */
  maxMembersPerRoom: number;
  /** TLS cert + key paths — set BOTH to serve wss:// instead of ws://. */
  tlsCertPath: string | undefined;
  tlsKeyPath: string | undefined;
  /** Only listed identities may join (invite-only). false = open (code only). */
  allowlistOnly: boolean;
  /**
   * Which workspace this server IS — `amalgative_manage` D15(i), decided
   * 2026-07-30.
   *
   * ⚠ **A self-hosted server is a firm, so it has exactly one.** A room id carries
   * a project and never a workspace, and Manage's permission model is per
   * workspace; on cloud the tenant is the same boundary under another name. The
   * cost is stated rather than hidden: one self-hosted server cannot host two
   * firms without a migration, and that is the deployment this product is for.
   */
  workspaceId: string;
  /**
   * `AMED_HOST_CODE` — a shared code any holder may CREATE Huddles with (docs/HUDDLE.md
   * §A3.4). Empty means none: then only the admin, and people the admin has added with
   * a personal code, may create. ⚠ Optional in the type so existing configs keep working.
   */
  hostCode?: string;
  /** `AMED_MAX_PDF_MB` — the largest document a Huddle accepts. Default 250 (§A6). */
  maxPdfMb?: number;
  /**
   * `AMED_SMTP_URL` — `smtps://user:pass@host:465` or `smtp://user:pass@host:587`
   * (docs/HUDDLE.md §A9.1). Empty = email OFF. ⚠⚠ **Carries a PASSWORD: never log it,
   * never echo it, never put it in an error.** Read it only through `mail.ts`
   * (`parseMailSettings`, `mailStatusLine`). ⚠ Optional so existing configs keep working.
   */
  smtpUrl?: string;
  /** `AMED_MAIL_FROM` — `"Amalgative Huddle" <huddle@firm.example>`. Required when SMTP is on. */
  mailFrom?: string;
  /**
   * `AMED_PUBLIC_URL` — where RECIPIENTS reach this server. ⚠ Required for any link in
   * a mail: behind NAT or Tailscale the server cannot know its own reachable name.
   */
  publicUrl?: string;
  /** `AMED_PKI_RELAY=1` — opt-in stateless CORS relay for Redline Web PKI (`/pki/{tsa,ocsp,crl,aia}`). */
  pkiRelay?: boolean;
  /** `AMED_PKI_RELAY_ORIGIN` — CORS Allow-Origin for `/pki/*` (defaults to `*`). */
  pkiRelayOrigin?: string;
  /** Upstream fetch timeout in ms for the PKI relay (defaults to 15000). */
  pkiRelayTimeoutMs?: number;
  /** Opt-in identity gate: `"off"` (default when unconfigured), `"optional"`, or `"required"`. */
  authMode?: "off" | "optional" | "required";
  /** `AMED_AUTH_EMAIL=1` — enable email magic-link / 6-digit OTP sign-in (requires SMTP). */
  authEmail?: boolean;
  /** `AMED_AUTH_ALLOWED_DOMAINS` — comma-separated email domains allowed to sign in. */
  authAllowedDomains?: string[];
  /** `AMED_AUTH_SESSION_TTL_HOURS` — lifetime of issued `ams_...` session tokens (default 168). */
  authSessionTtlHours?: number;
  /** `AMED_OIDC_ISSUER` — OpenID Connect issuer URL (enables SSO when paired with clientId). */
  oidcIssuer?: string;
  /** `AMED_OIDC_CLIENT_ID` — OIDC client identifier. */
  oidcClientId?: string;
  /** `AMED_OIDC_CLIENT_SECRET` — optional OIDC client secret (never logged or returned). */
  oidcClientSecret?: string;
  /** `AMED_OIDC_SCOPES` — space-separated scopes (default `"openid email profile"`). */
  oidcScopes?: string;
  /** `AMED_OIDC_REDIRECT_ORIGINS` — approved browser/app origins for OIDC completion redirects. */
  oidcAllowedRedirectOrigins?: string[];
  /** `AMED_METRICS=1` — enable Prometheus `/metrics` endpoint. */
  metricsEnabled?: boolean;
  /** `AMED_METRICS_PUBLIC=1` — serve `/metrics` without `AMED_ADMIN_TOKEN` (default requires admin token). */
  metricsPublic?: boolean;
  /** `AMED_LOG_FORMAT=json` — emit structured single-line JSON logs (default `"text"`). */
  logFormat?: "text" | "json";
  /** `AMED_BACKUP_INTERVAL_HOURS` — automatic SQLite hot-backup interval (0 = disabled). */
  backupIntervalHours?: number;
  /** `AMED_BACKUP_KEEP` — maximum rotated automatic backup files to retain (default 7). */
  backupKeep?: number;
  /** `AMED_STORAGE_WARN_MB` — surface warning in `/admin/state` when dataDir reaches this size (0 = disabled). */
  storageWarnMb?: number;
  /** `AMED_MAX_STORAGE_MB` — hard server storage cap rejecting new uploads with HTTP 413 (0 = unlimited). */
  maxStorageMb?: number;
  /** `AMED_AUDIT_RETENTION_DAYS` — days to retain audit log entries during maintenance (default 90; 0 = row-cap only). */
  auditRetentionDays?: number;
  /** `AMED_BLOB_DIR` — optional external directory for PDF, markup-set, and Draft asset blobs (keeps `rooms.db` small). */
  blobDir?: string;
  /** `AMED_MDNS=1` — advertise `_amalgative._tcp.local` on the local LAN via multicast DNS. */
  mdns?: boolean;
  /** `AMED_AUTO_REPLY_POLL_SECONDS` — background IMAP poll interval for 24/7 mail auto-reply (default 60; 0 disables timer). */
  autoReplyPollSeconds?: number;
  /** Optional explicit env overrides for per-service toggles (`AMED_ENABLE_*`, `AMED_PKI_RELAY`). */
  serviceEnvOverrides?: Partial<
    Record<"redline" | "draft" | "sequence" | "record" | "mailDav" | "mailShares" | "mailAutoReply" | "mcp" | "pkiRelay", boolean>
  >;
  /** Writable `server.env` path when running packaged or with `AMED_ENV_FILE`. */
  settingsFile?: string;
}

function num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== "" ? n : dflt;
}

function csvList(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseAuthMode(v: string | undefined): SelfHostedConfig["authMode"] {
  const s = (v ?? "").trim().toLowerCase();
  if (s === "off" || s === "optional" || s === "required") return s;
  return undefined;
}

function parseOptionalBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (!s) return undefined;
  if (s === "0" || s === "false" || s === "off" || s === "no") return false;
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true;
  return undefined;
}

function parseServiceEnvOverrides(env: NodeJS.ProcessEnv): NonNullable<SelfHostedConfig["serviceEnvOverrides"]> {
  const out: NonNullable<SelfHostedConfig["serviceEnvOverrides"]> = {};
  const map: Array<[keyof NonNullable<SelfHostedConfig["serviceEnvOverrides"]>, string]> = [
    ["redline", "AMED_ENABLE_REDLINE"],
    ["draft", "AMED_ENABLE_DRAFT"],
    ["sequence", "AMED_ENABLE_SEQUENCE"],
    ["record", "AMED_ENABLE_RECORD"],
    ["mailDav", "AMED_ENABLE_MAIL_DAV"],
    ["mailShares", "AMED_ENABLE_MAIL_SHARES"],
    ["mailAutoReply", "AMED_ENABLE_MAIL_AUTO_REPLY"],
    ["mcp", "AMED_ENABLE_MCP"],
    ["pkiRelay", "AMED_PKI_RELAY"],
  ];
  for (const [key, envName] of map) {
    const parsed = parseOptionalBool(env[envName]);
    if (parsed !== undefined) out[key] = parsed;
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SelfHostedConfig {
  return {
    host: env.AMED_SERVER_HOST ?? "0.0.0.0",
    port: num(env.AMED_SERVER_PORT, 8788),
    dataDir: env.AMED_DATA_DIR ?? "./data",
    licenseKey: env.AMED_LICENSE_KEY,
    licensePubKey: env.AMED_LICENSE_PUBKEY?.replace(/\\n/g, "\n"),
    dev: env.AMED_DEV === "1",
    joinCode: env.AMED_JOIN_CODE ?? "",
    adminToken: env.AMED_ADMIN_TOKEN ?? "",
    maxRooms: num(env.AMED_MAX_ROOMS, 0),
    maxMembersPerRoom: num(env.AMED_MAX_MEMBERS, 50),
    tlsCertPath: env.AMED_TLS_CERT,
    tlsKeyPath: env.AMED_TLS_KEY,
    allowlistOnly: env.AMED_ALLOWLIST_ONLY === "1",
    workspaceId: env.AMED_WORKSPACE_ID || "default",
    hostCode: env.AMED_HOST_CODE ?? "",
    maxPdfMb: num(env.AMED_MAX_PDF_MB, 250),
    smtpUrl: env.AMED_SMTP_URL ?? "",
    mailFrom: env.AMED_MAIL_FROM ?? "",
    publicUrl: env.AMED_PUBLIC_URL ?? "",
    pkiRelay: env.AMED_PKI_RELAY === "1",
    pkiRelayOrigin: env.AMED_PKI_RELAY_ORIGIN ?? "*",
    pkiRelayTimeoutMs: num(env.AMED_PKI_RELAY_TIMEOUT_MS, 15_000),
    authMode: parseAuthMode(env.AMED_AUTH_MODE),
    authEmail: env.AMED_AUTH_EMAIL === "1",
    authAllowedDomains: csvList(env.AMED_AUTH_ALLOWED_DOMAINS).map((d) => d.toLowerCase().replace(/^@+/, "")),
    authSessionTtlHours: num(env.AMED_AUTH_SESSION_TTL_HOURS, 168),
    oidcIssuer: (env.AMED_OIDC_ISSUER ?? "").trim(),
    oidcClientId: (env.AMED_OIDC_CLIENT_ID ?? "").trim(),
    oidcClientSecret: env.AMED_OIDC_CLIENT_SECRET ?? "",
    oidcScopes: (env.AMED_OIDC_SCOPES ?? "openid email profile").trim(),
    oidcAllowedRedirectOrigins: csvList(env.AMED_OIDC_REDIRECT_ORIGINS),
    metricsEnabled: env.AMED_METRICS === "1",
    metricsPublic: env.AMED_METRICS_PUBLIC === "1",
    logFormat: (env.AMED_LOG_FORMAT ?? "").trim().toLowerCase() === "json" ? "json" : "text",
    backupIntervalHours: num(env.AMED_BACKUP_INTERVAL_HOURS, 0),
    backupKeep: num(env.AMED_BACKUP_KEEP, 7),
    storageWarnMb: num(env.AMED_STORAGE_WARN_MB, 0),
    maxStorageMb: num(env.AMED_MAX_STORAGE_MB, 0),
    auditRetentionDays: num(env.AMED_AUDIT_RETENTION_DAYS, 90),
    blobDir: (env.AMED_BLOB_DIR ?? "").trim() || undefined,
    mdns: env.AMED_MDNS === "1",
    autoReplyPollSeconds: num(env.AMED_AUTO_REPLY_POLL_SECONDS, 60),
    serviceEnvOverrides: parseServiceEnvOverrides(env),
    settingsFile: (env.AMED_ENV_FILE ?? "").trim() || undefined,
  };
}
