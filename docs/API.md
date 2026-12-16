# Amalgative Server HTTP & WebSocket API Reference

Quick reference for the self-hosted HTTP & WebSocket API exposed by `apps/self-hosted` (see also the machine-readable OpenAPI 3.1 spec at [docs/openapi.yaml](openapi.yaml)).

---

## Public Discovery & Health

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /health` | None | Liveness probe (`{ ok: true }`). |
| `GET /info` | None | Server version, license (`Apache-2.0`), `adminConfigured`, `pkiRelay`, `auth`, per-product `schemas`. |
| `GET /admin` | None | Web Admin Console HTML UI (API actions require `AMED_ADMIN_TOKEN`). |
| `GET /p/<token>` | None | Public published schedule snapshot/export artifact. |
| `GET /d/<token>` | None | Public Huddle finished artifact download. |
| `GET/POST /s/<token>` | None (+ optional password form) | Public Plan Room shared PDF view/download. |

## Opt-In Identity (`/auth/*`)

See [IDENTITY.md](IDENTITY.md) for environment variables (`AMED_AUTH_MODE`, `AMED_AUTH_EMAIL`, `AMED_OIDC_*`).

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /auth/config` | None | Inspect enabled sign-in providers & domain policy. |
| `POST /auth/email/start` | None (rate-limited) | Send 6-digit OTP + optional magic link to `{ email }`. |
| `POST /auth/email/verify` | None (rate-limited) | Verify `{ challengeId, email, code }` -> `{ token: "ams_...", session }`. |
| `GET /auth/email/magic?token=` | None (rate-limited) | Consume single-use email magic link -> session token. |
| `GET /auth/oidc/start` | None | Start OIDC Authorization Code + PKCE (`S256`) login (`?redirect=`, `?format=json`). |
| `GET /auth/oidc/callback` | None | Exchange code, verify JWKS `id_token`, mint `ams_...` session. |
| `GET /auth/session` | `Bearer ams_...` | Return current session metadata. |
| `GET /auth/sessions` | `Bearer ams_...` | List active sessions for the signed-in identity (`current` flag included). |
| `POST /auth/logout` | `Bearer ams_...` | Revoke current session immediately. |
| `POST /auth/logout-others` | `Bearer ams_...` | Revoke all other sessions for the signed-in identity. |

## Sequence Workspace & Published Links

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /workspace/sheets` | Admin or `workspace-owner` token | List discovered Sequence sheet rooms & `sheetIds` in SQLite. |
| `GET /admin/permissions` · `PUT /admin/permissions` | Admin or `workspace-owner` token | Read/replace the Sequence workspace permission model. |
| `GET /admin/links` · `POST /admin/links` · `POST /admin/links/revoke` | Admin or `workspace-owner` token | List, mint, or revoke `/p/`, `/s/`, and `/d/` links. |

## Huddles, Plan Rooms & Draft Spaces

| Prefix | Auth | Spec / Details |
|---|---|---|
| `/huddles*` | Huddle ticket (`Bearer`), host key, or `hostCode`/admin on create | [HUDDLE.md](HUDDLE.md) — includes presenter viewport follow & email verification. |
| `/planrooms*` | Plan Room ticket (`Bearer`), host key, or `hostCode`/admin on create | [PLANROOM.md](PLANROOM.md) — includes `planroomState` WS pushes & invites. |
| `/draft-spaces*` | Draft Space ticket (`Bearer`), host key, or `hostCode`/admin on create | `POST /draft-spaces`, `/draft-spaces/join`, `GET /draft-spaces/:id`, invites, drawings, XREF/asset blobs (`PUT .../assets`, `GET .../assets/:assetId` with `ETag`), and `POST .../delete`. |

## Remote MCP & Web PKI Relay

| Method & Path | Auth | Purpose |
|---|---|---|
| `POST /mcp` | `Bearer ams_...` (vouched) or Admin token (`x-amalgative-identity`) | JSON-RPC 2.0 MCP tools: `sheet.permissions`, `sheet.readSnapshot`, `sheet.writeCell`. |
| `GET/POST /pki/{tsa,ocsp,crl,aia}` | None (`AMED_PKI_RELAY=1` opt-in) | SSRF-guarded Web PKI CORS relay for Redline Web. |

## Observability & Admin Console API (`Authorization: Bearer <AMED_ADMIN_TOKEN>`)

| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /metrics` | Admin token (or public if `AMED_METRICS_PUBLIC=1`) | Prometheus metrics (`AMED_METRICS=1` opt-in). |
| `GET /admin/state` | Admin | Server version, uptime, readiness checklist, SQLite/total disk usage, `storageWarning`, URLs, rooms, members. |
| `GET /admin/diagnostics` | Admin | Download redacted diagnostics JSON bundle (`PRAGMA quick_check`, counts, readiness, non-secret config, recent audit). |
| `POST /admin/rooms` · `/admin/kick` · `/admin/members` · `/admin/members/remove` | Admin | Manage room join codes, live connections, and allowlist/role members. |
| `GET/POST /admin/huddle-hosts*` | Admin | Issue or remove personal Huddle/Plan Room/Draft Space host codes. |
| `GET /admin/huddles` · `POST /admin/huddles/:id/{rekey,delete}` | Admin | Inspect, re-key, or purge Huddles. |
| `GET /admin/planrooms` · `POST /admin/planrooms/:id/{rekey,delete}` | Admin | Inspect, re-key, or delete Plan Rooms. |
| `GET /admin/draft-spaces` · `POST /admin/draft-spaces/:id/{rekey,delete}` | Admin | Inspect, re-key, or delete Draft Spaces. |
| `GET/POST /admin/owner-tokens*` | Admin | Mint or revoke scoped Sequence `workspace-owner` tokens. |
| `GET /admin/auth/sessions` · `POST /admin/auth/sessions/revoke` | Admin | List or revoke active Email/OIDC user sessions. |
| `GET /admin/chat` · `/admin/chat/export` · `POST /admin/chat/clear` | Admin | Inspect, JSON-export, or clear persisted room/Huddle chat threads. |
| `GET /admin/mail` · `POST /admin/mail/test` | Admin | Check redacted SMTP config & send fixed test message. |
| `POST /admin/backup` | Admin | Download consistent SQLite snapshot (`VACUUM INTO`). |
| `GET /admin/audit` | Admin | Query durable audit trail (`?limit=`, `?action=`, `?beforeId=`). |
| `GET /admin/webhooks` · `POST /admin/webhooks` · `/admin/webhooks/{delete,test}` | Admin | Manage SSRF-guarded HMAC-SHA256 outbound event webhooks (`secret` returned once). |
| `GET /admin/update-check` | Admin | On-demand GitHub latest release check (never polled automatically). |
