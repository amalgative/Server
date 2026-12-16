# Self-Hosted Identity (Email OTP / Magic-Link & OIDC SSO)

By default, Amalgative Server runs in **zero-config LAN join-code mode** (`authMode = "off"`).
When a team needs verifiable user identities — for permission enforcement in Sequence, author attribution in Draft, audit logs, or single sign-on — administrators can opt into **Email OTP / Magic-Link** sign-in, **OpenID Connect (OIDC)** SSO, or both.

When an identity provider is configured, authenticated clients receive a durable, revocable `ams_...` bearer session token. Passing that token in WebSocket `hello.token` gives the server a **cryptographically vouched identity** (`AuthResult.identity`), preventing clients from spoofing another user via `hello.identity`.

---

## Auth Modes (`AMED_AUTH_MODE`)

| Value | Behaviour |
|---|---|
| Unset (default) | Resolves to `"optional"` if `AMED_AUTH_EMAIL=1` or `AMED_OIDC_ISSUER` is set; otherwise `"off"`. |
| `off` | Disables `/auth/email/*` and `/auth/oidc/*`; accepts only legacy join codes and scoped room tickets. |
| `optional` | Enables `/auth/*` sign-in **and** still accepts legacy `AMED_JOIN_CODE` / per-room join codes. Ideal during rollout. |
| `required` | Rejects legacy join codes on general WebSocket rooms; clients must present a valid `ams_...` session token. **Note:** Huddle codes, Plan Room codes, Draft Space codes, and Sequence owner tokens remain scoped to their own endpoints and rooms. |

Additional access controls:

- `AMED_AUTH_ALLOWED_DOMAINS` — comma-separated list of permitted email domains (e.g. `firm.example,partner.example`).
- `AMED_ALLOWLIST_ONLY=1` — require the authenticated email to exist in the server's Members table (`/admin` → Live Rooms & Members).
- `AMED_AUTH_SESSION_TTL_HOURS` — session lifetime in hours (default `168`, clamped to `1..2160`).

---

## Option 1: Email 6-Digit OTP & Magic-Link Sign-In

Requires SMTP to be enabled (`AMED_SMTP_URL`, `AMED_MAIL_FROM`, and `AMED_PUBLIC_URL` for clickable magic links):

```bash
export AMED_PUBLIC_URL="https://collab.firm.example"
export AMED_SMTP_URL="smtps://mailer:password@smtp.firm.example:465"
export AMED_MAIL_FROM='"Amalgative Server" <collab@firm.example>'
export AMED_AUTH_EMAIL=1
export AMED_AUTH_MODE=optional
export AMED_AUTH_ALLOWED_DOMAINS="firm.example"
```

### Flow

1. Client calls `POST /auth/email/start` with `{ "email": "alice@firm.example" }`.
   - Rate-limited per IP and per email (1 send/minute, max 5 sends/hour).
   - Server sends an email containing a 6-digit one-time code and (when `AMED_PUBLIC_URL` is set) a one-click link to `GET /auth/email/magic?token=...`.
2. Client finishes via **either**:
   - `POST /auth/email/verify` with `{ "challengeId": "...", "email": "alice@firm.example", "code": "123456" }` (max 5 attempts, 10-minute expiry), or
   - Navigating to the magic link (`GET /auth/email/magic?token=...`), which exchanges the single-use link for a session token.
3. Server responds with `{ "ok": true, "token": "ams_...", "session": { ... } }`.

---

## Option 2: OpenID Connect (OIDC / SSO)

Works with **Google Workspace**, **Microsoft Entra ID**, **Authentik**, **Keycloak**, **Okta**, or any standards-compliant OpenID Connect provider supporting Authorization Code + **PKCE (`S256`)** and asymmetric `id_token` signing (`RS256`, `ES256`, or `EdDSA`).

Register the server's callback URL with your IdP:

```text
${AMED_PUBLIC_URL}/auth/oidc/callback
```

Configure environment variables:

```bash
export AMED_PUBLIC_URL="https://collab.firm.example"
export AMED_OIDC_ISSUER="https://accounts.google.com"
export AMED_OIDC_CLIENT_ID="<your-client-id>"
export AMED_OIDC_CLIENT_SECRET="<your-client-secret>"   # optional for public PKCE clients
export AMED_OIDC_SCOPES="openid email profile"
export AMED_OIDC_REDIRECT_ORIGINS="https://redline.firm.example,http://127.0.0.1:4173"
```

### Common Issuers

- **Google Workspace:** `https://accounts.google.com`
- **Microsoft Entra ID:** `https://login.microsoftonline.com/<tenant-id>/v2.0`
- **Authentik:** `https://auth.firm.example/application/o/<app-slug>/`
- **Keycloak:** `https://sso.firm.example/realms/<realm>`

### Flow

1. Client opens `GET /auth/oidc/start` (or `GET /auth/oidc/start?redirect=<approved-origin-url>` where the origin is listed in `AMED_OIDC_REDIRECT_ORIGINS`).
   - Passing `?format=json` returns `{ "authorizeUrl": "...", "state": "..." }` without a `302` redirect.
2. Provider redirects the browser back to `GET /auth/oidc/callback?code=...&state=...`.
3. Server exchanges the code with `code_verifier`, verifies the JWKS signature, `iss`, `aud`, `exp`, `nonce`, and `email_verified`, checks `AMED_AUTH_ALLOWED_DOMAINS` / `AMED_ALLOWLIST_ONLY`, and mints an `ams_...` session token.
   - If an approved `redirect` was supplied, redirects to `<redirect>#token=<token>` (URL fragment, never query string).
   - Otherwise serves a `no-store` confirmation HTML page (or JSON when `Accept: application/json`).

---

## Using & Managing Session Tokens

- **Inspect session:** `GET /auth/session` with `Authorization: Bearer ams_...`
- **Sign out (revoke self):** `POST /auth/logout` with `Authorization: Bearer ams_...`
- **WebSocket rooms:** Pass `"token": "ams_..."` in the WebSocket `hello` frame.
- **Admin console:** View active sessions, providers, last-seen timestamps, and revoke sessions immediately under `/admin` → **Hosts & Access** (`GET /admin/auth/sessions`, `POST /admin/auth/sessions/revoke`).
