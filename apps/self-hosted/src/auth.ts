/**
 * Opt-in Self-Hosted Identity (Milestone 4): Email Magic-Link/OTP + OIDC/SSO.
 *
 * Keeps LAN join-code mode as the zero-config default (`mode = "off"` when neither
 * `AMED_AUTH_EMAIL` nor `AMED_OIDC_ISSUER` is configured). When enabled, issues
 * revocable `ams_...` session tokens backed by SQLite hashes and provides
 * cryptographically vouched `AuthResult.identity` on WebSocket `hello`.
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  randomInt,
  timingSafeEqual,
  verify as verifySig,
  type JsonWebKeyInput,
} from "node:crypto";
import type { AuthChallengeRow, AuthSessionRow, LinkRateLimiter, SqliteStore } from "@amalgative/storage";
import type { ClaimsRoleMapper, OidcClaims } from "@amalgative/protocol";
import type { SelfHostedConfig } from "./config.ts";
import {
  buildSignInMail,
  isMailbox,
  mayMailSignIn,
  mayResendVerification,
  normaliseAddress,
  scrub,
  type Mailer,
} from "./mail.ts";

export type AuthMode = "off" | "optional" | "required";

export interface PublicAuthSession {
  id: string;
  identity: string;
  name: string;
  provider: "email" | "oidc";
  createdAt: number;
  expiresAt: number;
  lastSeen: number;
  revokedAt: number | null;
}

export interface AuthPublicConfig {
  mode: AuthMode;
  emailEnabled: boolean;
  oidcEnabled: boolean;
  oidcIssuer: string | null;
  allowedDomains: string[];
  sessionTtlHours: number;
  legacyJoinAllowed: boolean;
}

export type VerifySessionResult =
  | { kind: "not-a-session" }
  | { kind: "invalid" }
  | { kind: "valid"; session: PublicAuthSession };

export interface AuthHttpResult {
  status: number;
  body?: unknown;
  html?: string;
  redirect?: string;
  headers?: Record<string, string>;
}

export interface AuthServiceDeps {
  config: SelfHostedConfig;
  store: SqliteStore;
  secret: string;
  mailer: Mailer;
  publicUrl: string | null;
  runtime: { port: number; useTls: boolean };
  limiter: LinkRateLimiter;
  now?: () => number;
  fetchFn?: typeof fetch;
  /**
   * Optional OIDC claims-to-role policy hook. When provided, it runs after ID token
   * signature/issuer/nonce validation and replaces the default email/domain allowlist
   * check (`allow` denies sign-in with HTTP 403; `role` syncs `store.upsertMember`).
   */
  claimsMapper?: ClaimsRoleMapper;
}

export interface AuthService {
  readonly mode: AuthMode;
  statusLine(): string;
  publicConfig(): AuthPublicConfig;
  verifySession(rawToken: string): VerifySessionResult;
  startEmail(req: { body: unknown; ip: string }): Promise<AuthHttpResult>;
  verifyEmail(req: { body: unknown; ip: string }): AuthHttpResult;
  consumeMagic(req: { token: string; acceptHtml: boolean; ip: string }): AuthHttpResult;
  startOidc(req: { redirect?: string | null; format?: string | null }): Promise<AuthHttpResult>;
  callbackOidc(req: { code?: string | null; state?: string | null; error?: string | null; acceptHtml: boolean }): Promise<AuthHttpResult>;
  getSession(authorization: string | undefined): AuthHttpResult;
  logout(authorization: string | undefined): AuthHttpResult;
  listOwnSessions(authorization: string | undefined): AuthHttpResult;
  logoutOtherSessions(authorization: string | undefined): AuthHttpResult;
  adminListSessions(): { config: AuthPublicConfig; sessions: PublicAuthSession[] };
  adminRevokeSession(body: unknown): AuthHttpResult;
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  fetchedAt: number;
}

type JwkKey = JsonWebKeyInput["key"];

interface CachedJwks {
  keys: JwkKey[];
  fetchedAt: number;
}

interface PendingOidcState {
  codeVerifier: string;
  nonce: string;
  redirectTo: string | null;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 10 * 60_000;
const CHALLENGE_MAX_ATTEMPTS = 5;
const OIDC_STATE_TTL_MS = 10 * 60_000;
const OIDC_STATE_MAX = 500;
const DISCOVERY_CACHE_MS = 60 * 60_000;
const JWKS_CACHE_MS = 15 * 60_000;
const LAST_SEEN_THROTTLE_MS = 60_000;

const sha256B64 = (s: string): string => createHash("sha256").update(s, "utf8").digest("base64url");

const isLoopbackHost = (host: string): boolean => {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
};

function validateIssuerUrl(raw: string, allowHttp: boolean): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`AMED_OIDC_ISSUER is not a valid URL: ${raw}`);
  }
  if (u.username || u.password) throw new Error("AMED_OIDC_ISSUER must not contain credentials");
  if (u.protocol === "https:") return raw.replace(/\/+$/, "");
  if (u.protocol === "http:" && (allowHttp || isLoopbackHost(u.hostname))) return raw.replace(/\/+$/, "");
  throw new Error("AMED_OIDC_ISSUER must use https:// (http:// is allowed only for loopback or AMED_DEV=1)");
}

function publicSession(r: AuthSessionRow): PublicAuthSession {
  return {
    id: r.id,
    identity: r.identity,
    name: r.name,
    provider: r.provider,
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    lastSeen: r.lastSeen,
    revokedAt: r.revokedAt,
  };
}

function b64UrlJson<T = Record<string, unknown>>(part: string): T | null {
  try {
    const raw = Buffer.from(part, "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;"));
}

const NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function renderSignInHtml(opts: { ok: true; token: string; identity: string } | { ok: false; message: string }): string {
  if (!opts.ok) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Amalgative Sign-In Error</title></head><body><h1>Sign-in failed</h1><p>${escHtml(opts.message)}</p></body></html>`;
  }
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8"><title>Amalgative Sign-In Complete</title>',
    "<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#111}code,textarea{font-family:monospace;font-size:13px}textarea{width:100%;height:72px;padding:8px}</style>",
    "</head><body>",
    `<h1>Signed in as ${escHtml(opts.identity)}</h1>`,
    "<p>Copy this session token and paste it into your Amalgative app:</p>",
    `<textarea readonly onclick="this.select()">${escHtml(opts.token)}</textarea>`,
    "</body></html>",
  ].join("");
}

function bearerToken(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return m ? m[1]!.trim() : null;
}

export function createAuthService(deps: AuthServiceDeps): AuthService {
  const { config, store, secret, mailer, publicUrl, runtime, limiter } = deps;
  const nowFn = deps.now ?? (() => Date.now());
  const fetchFn = deps.fetchFn ?? fetch;

  const emailRequested = !!config.authEmail;
  const oidcRaw = (config.oidcIssuer ?? "").trim();
  const oidcClientId = (config.oidcClientId ?? "").trim();
  const oidcClientSecret = config.oidcClientSecret ?? "";
  const oidcRequested = oidcRaw.length > 0 || oidcClientId.length > 0;

  if (emailRequested && !mailer.enabled) {
    throw new Error("AMED_AUTH_EMAIL=1 requires AMED_SMTP_URL and AMED_MAIL_FROM to be configured");
  }

  let oidcIssuer: string | null = null;
  if (oidcRequested) {
    if (!oidcRaw) throw new Error("AMED_OIDC_ISSUER is required when AMED_OIDC_CLIENT_ID is set");
    if (!oidcClientId) throw new Error("AMED_OIDC_CLIENT_ID is required when AMED_OIDC_ISSUER is set");
    oidcIssuer = validateIssuerUrl(oidcRaw, !!config.dev);
  }

  const mode: AuthMode = config.authMode ?? (emailRequested || oidcIssuer ? "optional" : "off");
  const emailEnabled = mode !== "off" && emailRequested;
  const oidcEnabled = mode !== "off" && !!oidcIssuer;
  const allowedDomains = (config.authAllowedDomains ?? []).map((d) => d.toLowerCase().replace(/^@+/, "")).filter(Boolean);
  const rawTtl = config.authSessionTtlHours ?? 168;
  const sessionTtlHours = Math.min(2160, Math.max(1, Math.round(Number.isFinite(rawTtl) ? rawTtl : 168)));
  const sessionTtlMs = sessionTtlHours * 3_600_000;
  const oidcScopes = (config.oidcScopes ?? "openid email profile").trim() || "openid email profile";
  const allowedRedirectOrigins = new Set<string>(
    (config.oidcAllowedRedirectOrigins ?? []).map((raw) => {
      try {
        return new URL(raw).origin;
      } catch {
        throw new Error(`Invalid AMED_OIDC_REDIRECT_ORIGINS entry: ${raw}`);
      }
    }),
  );

  const authHmacSecret = createHmac("sha256", secret).update("auth:v1").digest();
  const otpHash = (challengeId: string, email: string, code: string): string =>
    createHmac("sha256", authHmacSecret).update(`otp\u0000${challengeId}\u0000${normaliseAddress(email)}\u0000${code}`).digest("base64url");

  let discoveryCache: OidcDiscovery | null = null;
  let jwksCache: CachedJwks | null = null;
  const pendingStates = new Map<string, PendingOidcState>();

  function publicConfig(): AuthPublicConfig {
    return {
      mode,
      emailEnabled,
      oidcEnabled,
      oidcIssuer: oidcEnabled ? oidcIssuer : null,
      allowedDomains: [...allowedDomains],
      sessionTtlHours,
      legacyJoinAllowed: mode !== "required",
    };
  }

  function statusLine(): string {
    if (mode === "off") return "off (legacy join code only)";
    const methods: string[] = [];
    if (emailEnabled) methods.push("email");
    if (oidcEnabled) methods.push(`oidc:${oidcIssuer}`);
    return `${mode} (${methods.length ? methods.join(", ") : "no interactive providers"})`;
  }

  function isIdentityAllowed(rawEmail: string): boolean {
    const email = normaliseAddress(rawEmail);
    if (!isMailbox(email)) return false;
    if (allowedDomains.length > 0) {
      const domain = email.slice(email.indexOf("@") + 1);
      if (!allowedDomains.includes(domain)) return false;
    }
    if (config.allowlistOnly && !store.getMember(email)) return false;
    return true;
  }

  function mintSession(input: { identity: string; name: string; provider: "email" | "oidc" }): {
    token: string;
    session: PublicAuthSession;
  } {
    const now = nowFn();
    const id = `ses-${randomBytes(8).toString("hex")}`;
    const token = `ams_${randomBytes(32).toString("base64url")}`;
    const row: AuthSessionRow = {
      id,
      identity: normaliseAddress(input.identity),
      name: input.name.trim(),
      provider: input.provider,
      tokenHash: sha256B64(token),
      createdAt: now,
      expiresAt: now + sessionTtlMs,
      lastSeen: now,
      revokedAt: null,
    };
    store.createAuthSession(row);
    return { token, session: publicSession(row) };
  }

  function verifySession(rawToken: string): VerifySessionResult {
    if (!rawToken || !rawToken.startsWith("ams_")) return { kind: "not-a-session" };
    const now = nowFn();
    const row = store.findActiveAuthSessionByTokenHash(sha256B64(rawToken), now);
    if (!row) return { kind: "invalid" };
    if (now - row.lastSeen > LAST_SEEN_THROTTLE_MS) {
      store.touchAuthSession(row.id, now);
    }
    return { kind: "valid", session: publicSession(row) };
  }

  function baseUrl(): string {
    if (publicUrl) return publicUrl;
    const scheme = runtime.useTls ? "https" : "http";
    return `${scheme}://127.0.0.1:${runtime.port}`;
  }

  async function startEmail(req: { body: unknown; ip: string }): Promise<AuthHttpResult> {
    if (!limiter.allow(req.ip, nowFn())) return { status: 429, body: { error: "too many requests" } };
    if (!emailEnabled) return { status: 404, body: { error: "email sign-in is not enabled" } };
    const body = req.body && typeof req.body === "object" ? (req.body as { email?: unknown }) : {};
    if (typeof body.email !== "string") return { status: 400, body: { error: "email is required" } };
    const email = normaliseAddress(body.email);
    if (!isMailbox(email)) return { status: 400, body: { error: "not a valid email address" } };
    if (!isIdentityAllowed(email)) {
      return { status: 403, body: { error: "this email address is not permitted on this server" } };
    }

    const now = nowFn();
    store.pruneAuthChallenges(now);
    const recent = store.recentAuthChallengeTimes(email, now - 3_600_000);
    const resend = mayResendVerification(recent, now);
    if (!resend.ok) {
      return { status: 429, body: { error: "too many sign-in emails requested", retryAt: resend.retryAt } };
    }

    const permitRes = mayMailSignIn(email, { allowed: true });
    if (!permitRes.ok) return { status: 403, body: { error: permitRes.message } };

    const challengeId = `ch-${randomBytes(8).toString("hex")}`;
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const magicToken = randomBytes(24).toString("base64url");
    const challenge: AuthChallengeRow = {
      id: challengeId,
      email,
      codeHash: otpHash(challengeId, email, code),
      magicHash: sha256B64(magicToken),
      createdAt: now,
      expiresAt: now + CHALLENGE_TTL_MS,
      attemptsLeft: CHALLENGE_MAX_ATTEMPTS,
      consumedAt: null,
    };
    store.createAuthChallenge(challenge);

    const magicUrl = publicUrl ? `${publicUrl}/auth/email/magic?token=${encodeURIComponent(magicToken)}` : null;
    const mail = buildSignInMail({ code, magicUrl, expiresMinutes: 10 });
    const sent = await mailer.send({ permit: permitRes.permit, mail });
    if (!sent.ok) {
      return { status: sent.reason === "off" ? 503 : 502, body: { error: sent.error } };
    }
    return { status: 200, body: { ok: true, challengeId, expiresInSec: CHALLENGE_TTL_MS / 1000, expiresAt: challenge.expiresAt } };
  }

  function verifyEmail(req: { body: unknown; ip: string }): AuthHttpResult {
    if (!limiter.allow(req.ip, nowFn())) return { status: 429, body: { error: "too many requests" } };
    if (!emailEnabled) return { status: 404, body: { error: "email sign-in is not enabled" } };
    const body = req.body && typeof req.body === "object" ? (req.body as { challengeId?: unknown; email?: unknown; code?: unknown }) : {};
    if (typeof body.challengeId !== "string" || typeof body.email !== "string" || typeof body.code !== "string") {
      return { status: 400, body: { error: "challengeId, email, and code are required" } };
    }

    const email = normaliseAddress(body.email);
    const code = body.code.replace(/\s+/g, "");
    const now = nowFn();
    const ch = store.getAuthChallenge(body.challengeId);
    if (!ch || ch.consumedAt !== null || ch.email !== email) {
      return { status: 401, body: { error: "invalid or already used sign-in challenge" } };
    }
    if (!(now < ch.expiresAt)) {
      return { status: 401, body: { error: "sign-in code expired" } };
    }
    if (ch.attemptsLeft <= 0) {
      return { status: 401, body: { error: "too many failed attempts" } };
    }

    const remaining = ch.attemptsLeft - 1;
    store.updateAuthChallengeAttempts(ch.id, remaining);
    const want = Buffer.from(ch.codeHash, "utf8");
    const got = Buffer.from(otpHash(ch.id, email, code), "utf8");
    if (want.length !== got.length || !timingSafeEqual(want, got)) {
      return { status: 401, body: { error: remaining <= 0 ? "too many failed attempts" : "invalid sign-in code" } };
    }

    if (!store.consumeAuthChallenge(ch.id, now)) {
      return { status: 401, body: { error: "sign-in challenge is no longer valid" } };
    }
    if (!isIdentityAllowed(ch.email)) {
      return { status: 403, body: { error: "this email address is not permitted on this server" } };
    }

    const { token, session } = mintSession({ identity: ch.email, name: "", provider: "email" });
    return { status: 200, body: { ok: true, token, session } };
  }

  function consumeMagic(req: { token: string; acceptHtml: boolean; ip: string }): AuthHttpResult {
    if (!limiter.allow(req.ip, nowFn())) {
      const msg = "too many requests";
      return req.acceptHtml
        ? { status: 429, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 429, body: { error: msg } };
    }
    if (!emailEnabled) {
      const msg = "email sign-in is not enabled";
      return req.acceptHtml
        ? { status: 404, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 404, body: { error: msg } };
    }
    const rawToken = req.token.trim();
    if (!rawToken) {
      const msg = "missing magic-link token";
      return req.acceptHtml
        ? { status: 400, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 400, body: { error: msg } };
    }

    const now = nowFn();
    const ch = store.findAuthChallengeByMagicHash(sha256B64(rawToken));
    if (!ch || ch.consumedAt !== null || !(now < ch.expiresAt) || !store.consumeAuthChallenge(ch.id, now)) {
      const msg = "magic link is invalid or expired";
      return req.acceptHtml
        ? { status: 401, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 401, body: { error: msg } };
    }
    if (!isIdentityAllowed(ch.email)) {
      const msg = "this email address is not permitted on this server";
      return req.acceptHtml
        ? { status: 403, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 403, body: { error: msg } };
    }

    const { token, session } = mintSession({ identity: ch.email, name: "", provider: "email" });
    if (req.acceptHtml) {
      return { status: 200, html: renderSignInHtml({ ok: true, token, identity: session.identity }), headers: NO_STORE_HEADERS };
    }
    return { status: 200, body: { ok: true, token, session }, headers: NO_STORE_HEADERS };
  }

  async function getDiscovery(): Promise<OidcDiscovery> {
    const now = nowFn();
    if (discoveryCache && now - discoveryCache.fetchedAt < DISCOVERY_CACHE_MS) return discoveryCache;
    if (!oidcIssuer) throw new Error("OIDC is not configured");
    const url = `${oidcIssuer}/.well-known/openid-configuration`;
    const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`OIDC discovery HTTP ${res.status}`);
    const doc = (await res.json()) as Record<string, unknown>;
    if (
      typeof doc.issuer !== "string" ||
      typeof doc.authorization_endpoint !== "string" ||
      typeof doc.token_endpoint !== "string" ||
      typeof doc.jwks_uri !== "string"
    ) {
      throw new Error("OIDC discovery document missing required endpoints");
    }
    discoveryCache = {
      issuer: doc.issuer.replace(/\/+$/, ""),
      authorization_endpoint: doc.authorization_endpoint,
      token_endpoint: doc.token_endpoint,
      jwks_uri: doc.jwks_uri,
      fetchedAt: now,
    };
    return discoveryCache;
  }

  async function getJwks(jwksUri: string, forceRefresh = false): Promise<JwkKey[]> {
    const now = nowFn();
    if (!forceRefresh && jwksCache && now - jwksCache.fetchedAt < JWKS_CACHE_MS) return jwksCache.keys;
    const res = await fetchFn(jwksUri, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`OIDC JWKS HTTP ${res.status}`);
    const doc = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(doc.keys)) throw new Error("OIDC JWKS missing keys array");
    jwksCache = { keys: doc.keys as JwkKey[], fetchedAt: now };
    return jwksCache.keys;
  }

  async function verifyIdToken(idToken: string, discovery: OidcDiscovery, expectedNonce: string): Promise<OidcClaims> {
    const parts = idToken.split(".");
    if (parts.length !== 3) throw new Error("malformed id_token");
    const [hdrPart, payPart, sigPart] = parts as [string, string, string];
    const header = b64UrlJson<{ alg?: unknown; kid?: unknown }>(hdrPart);
    const payload = b64UrlJson<Record<string, unknown>>(payPart);
    if (!header || !payload) throw new Error("unreadable id_token JSON");

    const alg = header.alg;
    if (alg !== "RS256" && alg !== "ES256" && alg !== "EdDSA") {
      throw new Error(`unsupported id_token alg: ${String(alg)}`);
    }

    const kid = typeof header.kid === "string" ? header.kid : undefined;
    let keys = await getJwks(discovery.jwks_uri, false);
    let matches = keys.filter((k) => {
      const kAny = k as JwkKey & { kid?: string; use?: string };
      if (kAny.use && kAny.use !== "sig") return false;
      if (kid && kAny.kid !== kid) return false;
      return true;
    });
    if (matches.length === 0 && kid) {
      keys = await getJwks(discovery.jwks_uri, true);
      matches = keys.filter((k) => {
        const kAny = k as JwkKey & { kid?: string; use?: string };
        return (!kAny.use || kAny.use === "sig") && kAny.kid === kid;
      });
    }
    if (matches.length === 0) throw new Error("no matching OIDC signing key");

    const signingInput = Buffer.from(`${hdrPart}.${payPart}`, "utf8");
    const signature = Buffer.from(sigPart, "base64url");
    let verified = false;
    for (const jwk of matches) {
      try {
        const keyObj = createPublicKey({ key: jwk, format: "jwk" });
        if (alg === "RS256") {
          verified = verifySig("RSA-SHA256", signingInput, keyObj, signature);
        } else if (alg === "ES256") {
          verified = verifySig("SHA256", signingInput, { key: keyObj, dsaEncoding: "ieee-p1363" }, signature);
        } else {
          verified = verifySig(null, signingInput, keyObj, signature);
        }
        if (verified) break;
      } catch {
        // Try next key if multiple keys match.
      }
    }
    if (!verified) throw new Error("invalid id_token signature");

    const now = nowFn();
    const iss = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
    if (iss !== discovery.issuer) throw new Error("id_token issuer mismatch");

    const audOk =
      typeof payload.aud === "string"
        ? payload.aud === oidcClientId
        : Array.isArray(payload.aud) && payload.aud.includes(oidcClientId);
    if (!audOk) throw new Error("id_token audience mismatch");

    if (typeof payload.exp !== "number" || payload.exp * 1000 <= now - 30_000) {
      throw new Error("id_token expired");
    }
    if (payload.nonce !== expectedNonce) throw new Error("id_token nonce mismatch");
    if (payload.email_verified === false) throw new Error("OIDC email is not verified");
    if (typeof payload.email !== "string" || !isMailbox(normaliseAddress(payload.email))) {
      throw new Error("id_token missing valid email claim");
    }

    const groups = Array.isArray(payload.groups)
      ? payload.groups.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
      : undefined;

    return {
      ...(typeof payload.sub === "string" ? { sub: payload.sub } : {}),
      email: normaliseAddress(payload.email),
      name: typeof payload.name === "string" ? payload.name.trim() : "",
      ...(groups ? { groups } : {}),
      raw: payload,
    };
  }

  function validateRedirect(raw: string | null | undefined): { ok: true; url: string | null } | { ok: false; error: string } {
    if (!raw) return { ok: true, url: null };
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return { ok: false, error: "invalid redirect URL" };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return { ok: false, error: "redirect must use http or https" };
    }
    if (!allowedRedirectOrigins.has(u.origin)) {
      return { ok: false, error: "redirect origin is not in AMED_OIDC_REDIRECT_ORIGINS" };
    }
    return { ok: true, url: u.toString() };
  }

  function prunePendingStates(now: number): void {
    for (const [k, v] of pendingStates) {
      if (v.expiresAt <= now) pendingStates.delete(k);
    }
    while (pendingStates.size >= OIDC_STATE_MAX) {
      const oldest = pendingStates.keys().next().value;
      if (oldest === undefined) break;
      pendingStates.delete(oldest);
    }
  }

  async function startOidc(req: { redirect?: string | null; format?: string | null }): Promise<AuthHttpResult> {
    if (!oidcEnabled) return { status: 404, body: { error: "OIDC sign-in is not enabled" } };
    const redir = validateRedirect(req.redirect);
    if (!redir.ok) return { status: 400, body: { error: redir.error } };

    let discovery: OidcDiscovery;
    try {
      discovery = await getDiscovery();
    } catch (e) {
      return { status: 502, body: { error: e instanceof Error ? e.message : "OIDC discovery failed" } };
    }

    const now = nowFn();
    prunePendingStates(now);
    const state = randomBytes(20).toString("base64url");
    const nonce = randomBytes(20).toString("base64url");
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
    pendingStates.set(state, {
      codeVerifier,
      nonce,
      redirectTo: redir.url,
      expiresAt: now + OIDC_STATE_TTL_MS,
    });

    const params = new URLSearchParams({
      response_type: "code",
      client_id: oidcClientId,
      redirect_uri: `${baseUrl()}/auth/oidc/callback`,
      scope: oidcScopes,
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
    const authorizeUrl = `${discovery.authorization_endpoint}?${params.toString()}`;
    if (req.format === "json") {
      return { status: 200, body: { authorizeUrl, state }, headers: NO_STORE_HEADERS };
    }
    return { status: 302, redirect: authorizeUrl, headers: NO_STORE_HEADERS };
  }

  async function callbackOidc(req: {
    code?: string | null;
    state?: string | null;
    error?: string | null;
    acceptHtml: boolean;
  }): Promise<AuthHttpResult> {
    if (!oidcEnabled) {
      const msg = "OIDC sign-in is not enabled";
      return req.acceptHtml ? { status: 404, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS } : { status: 404, body: { error: msg } };
    }
    if (req.error) {
      const msg = `provider refused sign-in: ${req.error}`;
      return req.acceptHtml ? { status: 400, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS } : { status: 400, body: { error: msg } };
    }
    const stateKey = (req.state ?? "").trim();
    const code = (req.code ?? "").trim();
    if (!stateKey || !code) {
      const msg = "missing code or state parameter";
      return req.acceptHtml ? { status: 400, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS } : { status: 400, body: { error: msg } };
    }

    const pending = pendingStates.get(stateKey);
    pendingStates.delete(stateKey);
    const now = nowFn();
    if (!pending || pending.expiresAt <= now) {
      const msg = "OIDC state is invalid or expired";
      return req.acceptHtml ? { status: 400, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS } : { status: 400, body: { error: msg } };
    }

    const secretsToScrub = oidcClientSecret ? [oidcClientSecret, encodeURIComponent(oidcClientSecret)] : [];
    let claims: OidcClaims;
    let discovery: OidcDiscovery;
    try {
      discovery = await getDiscovery();
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: `${baseUrl()}/auth/oidc/callback`,
        client_id: oidcClientId,
        code_verifier: pending.codeVerifier,
      });
      if (oidcClientSecret) form.set("client_secret", oidcClientSecret);

      const tokRes = await fetchFn(discovery.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokRes.ok) {
        const text = scrub(await tokRes.text(), secretsToScrub).slice(0, 200);
        throw new Error(`token exchange failed (HTTP ${tokRes.status}${text ? `: ${text}` : ""})`);
      }
      const tokJson = (await tokRes.json()) as { id_token?: unknown };
      if (typeof tokJson.id_token !== "string" || !tokJson.id_token) {
        throw new Error("token response missing id_token");
      }
      claims = await verifyIdToken(tokJson.id_token, discovery, pending.nonce);
    } catch (e) {
      const msg = scrub(e instanceof Error ? e.message : "OIDC authentication failed", secretsToScrub);
      return req.acceptHtml
        ? { status: 401, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 401, body: { error: msg } };
    }

    if (deps.claimsMapper) {
      const decision = await deps.claimsMapper(claims, {
        issuer: discovery.issuer,
        provider: "oidc",
        workspaceId: config.workspaceId,
      });
      if (!decision.allow) {
        const msg = decision.reason?.trim() || "this account is not permitted to sign in on this server";
        return req.acceptHtml
          ? { status: 403, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
          : { status: 403, body: { error: msg } };
      }
      if (decision.role) {
        store.upsertMember(claims.email, decision.role);
      }
    } else if (!isIdentityAllowed(claims.email)) {
      const msg = "this account is not permitted to sign in on this server";
      return req.acceptHtml
        ? { status: 403, html: renderSignInHtml({ ok: false, message: msg }), headers: NO_STORE_HEADERS }
        : { status: 403, body: { error: msg } };
    }

    const { token, session } = mintSession({ identity: claims.email, name: claims.name, provider: "oidc" });
    if (pending.redirectTo) {
      const base = pending.redirectTo.split("#")[0]!;
      return {
        status: 302,
        redirect: `${base}#token=${encodeURIComponent(token)}`,
        headers: NO_STORE_HEADERS,
      };
    }
    if (req.acceptHtml) {
      return { status: 200, html: renderSignInHtml({ ok: true, token, identity: session.identity }), headers: NO_STORE_HEADERS };
    }
    return { status: 200, body: { ok: true, token, session }, headers: NO_STORE_HEADERS };
  }

  function getSession(authorization: string | undefined): AuthHttpResult {
    const token = bearerToken(authorization);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const verified = verifySession(token);
    if (verified.kind !== "valid") return { status: 401, body: { error: "invalid or expired session token" } };
    return { status: 200, body: { ok: true, session: verified.session } };
  }

  function logout(authorization: string | undefined): AuthHttpResult {
    const token = bearerToken(authorization);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const verified = verifySession(token);
    if (verified.kind !== "valid") return { status: 401, body: { error: "invalid or expired session token" } };
    store.revokeAuthSession(verified.session.id, nowFn());
    return { status: 200, body: { ok: true, revoked: verified.session.id } };
  }

  function listOwnSessions(authorization: string | undefined): AuthHttpResult {
    const token = bearerToken(authorization);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const verified = verifySession(token);
    if (verified.kind !== "valid") return { status: 401, body: { error: "invalid or expired session token" } };
    const now = nowFn();
    const sessions = store.listAuthSessionsForIdentity(verified.session.identity, now).map((r) => ({
      ...publicSession(r),
      current: r.id === verified.session.id,
    }));
    return { status: 200, body: { ok: true, sessions }, headers: NO_STORE_HEADERS };
  }

  function logoutOtherSessions(authorization: string | undefined): AuthHttpResult {
    const token = bearerToken(authorization);
    if (!token) return { status: 401, body: { error: "missing bearer token" } };
    const verified = verifySession(token);
    if (verified.kind !== "valid") return { status: 401, body: { error: "invalid or expired session token" } };
    const revoked = store.revokeOtherAuthSessions(verified.session.identity, verified.session.id, nowFn());
    return { status: 200, body: { ok: true, revoked }, headers: NO_STORE_HEADERS };
  }

  function adminListSessions(): { config: AuthPublicConfig; sessions: PublicAuthSession[] } {
    return {
      config: publicConfig(),
      sessions: store.listAuthSessions().map(publicSession),
    };
  }

  function adminRevokeSession(body: unknown): AuthHttpResult {
    const b = body && typeof body === "object" ? (body as { id?: unknown; identity?: unknown }) : {};
    const now = nowFn();
    if (typeof b.id === "string" && b.id.trim()) {
      const revoked = store.revokeAuthSession(b.id.trim(), now);
      return revoked ? { status: 200, body: { ok: true, revoked: 1 } } : { status: 404, body: { error: "session not found or already revoked" } };
    }
    if (typeof b.identity === "string" && b.identity.trim()) {
      const count = store.revokeAuthSessionsForIdentity(normaliseAddress(b.identity), now);
      return { status: 200, body: { ok: true, revoked: count } };
    }
    return { status: 400, body: { error: "id or identity is required" } };
  }

  return {
    mode,
    statusLine,
    publicConfig,
    verifySession,
    startEmail,
    verifyEmail,
    consumeMagic,
    startOidc,
    callbackOidc,
    getSession,
    logout,
    listOwnSessions,
    logoutOtherSessions,
    adminListSessions,
    adminRevokeSession,
  };
}
