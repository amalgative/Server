# Changelog

All notable changes to **Amalgative Server** are documented in this file.

## 0.2.20

### Added
- **Record admin operations, JSONL export & diagnostics:**
  - Added `GET /admin/record-portal-links`, `POST /admin/record-portal-links/:workspace/:id/revoke`, and `GET /admin/record-workspaces/:workspace/export` (NDJSON / JSONL event-log backup download), documented in `docs/openapi.yaml`.
  - Added **Export JSONL** action to **Record Workspaces** and a **Record Portal Links** card with status pills and one-click **Revoke** in `/admin`.
  - Added `"record_workspace"` deep-link kind (`amalgative-record://open`) to `GET /open/resource`.
  - Added `record_portal_links` table count and a `record` diagnostic check in `tools/doctor.mjs` (active/expired/revoked portal link counts and missing `record_blobs` detection across inline `blobs` and `blob_external`).
  - Allowed `SqliteStore.listRecordPortalLinks(workspace?)` to query all workspaces and added `listRecordBlobMeta(workspace?)`.
- **Cross-suite drift guards & live E2E coverage:**
  - Added coupling **(17)** (Amalgative Record client, event envelope, and portal link contract) and **(18)** (Amalgative Mail 24/7 auto-reply routes and DTO fields) to `packages/protocol/test/vendorDrift.test.ts`, and updated the coupling workflow.
  - Extended `apps/self-hosted/test/crossSuite.e2e.test.ts` to exercise Record's real `createPortalLink`, `listPortalLinks`, `revokePortalLink`, `parseInboundDeepLink`, `davFeedUrls`, `buildLogCheckpoint`, and `verifyLogCheckpoint` against the live server and admin endpoints.

## 0.2.19

### Added
- **First-class Amalgative Record support (Phase B):**
  - Added live `record` service toggle (`AMED_ENABLE_RECORD`, default `true`) in `/admin`, `GET /info`, and `GET /admin/state` (returns `503 { error: "service disabled", service: "record" }` when disabled).
  - Added SQLite `record_events` (append-only set-union log, `UNIQUE(workspace, id)`, `INSERT OR IGNORE`, incremental conflict return) and `record_blobs` tables, backing `POST /record/workspaces/:workspace/events/sync`, `PUT`/`GET /record/workspaces/:workspace/blobs/:id` (honors `AMED_BLOB_DIR`, `checkStorageQuota`, and `302` presigned S3/R2 redirects via `recordBlobStore.presignGet`), and `"record.synced"` webhooks.
  - Added `"record_job"` deep link (`amalgative-record://open`) to `GET /open/resource`, plus Record statutory deadline/escalation VEVENTs (`amalgative-rec-*@amalgative`) in `/caldav/team/` and Record contact vCard 3.0 entries (`amalgative-rec-contact-*`) in `/carddav/directory/`.
  - Added scoped, expiring, revocable external portal links (`POST`/`GET /record/workspaces/:workspace/portal-links`, `POST .../revoke`, `GET /record/portal/:token`) matching `Amalgative Record/src/portal/link.ts` (opaque SHA-256-hashed tokens, no account required, immediate revocation, distinguishable `unknown`/`revoked`/`wrong-scope`/`expired` refusals, `record.portal.{opened,revoked}` events).
  - Added **Record Workspaces** card in `/admin` (`GET /admin/record-workspaces`), `storage.record` telemetry, `doctor.mjs` table counts, OpenAPI 3.1 entries, and live cross-suite E2E tests importing Record's actual `server-client.ts` and `docs/store.ts`.

## 0.2.18

### Fixed
- **Sequence CalDAV export for A5-synced schedules (`/caldav/team/`):** Replaced single `start`/`finish` column binding in `routes/dav.ts` with prioritized candidate date-column buckets so empty derived `start` / `finish` columns (never written over the sync wire under Sequence A5) no longer shadow authored date columns (`deadline`, `constraintDate`, `actualStart`/`actualFinish`, `baselineStart`/`baselineFinish`, or custom `type: "date"` columns). Also clamped `DTEND >= DTSTART` when authored dates invert.

## 0.2.17

### Added
- **Live per-service toggles in `/admin` and `AMED_ENABLE_*` environment defaults:**
  - Added a SQLite-backed `server_services` toggle registry supporting 8 services: `redline`, `draft`, `sequence`, `mailDav`, `mailShares`, `mailAutoReply`, `mcp`, and `pkiRelay` (all enabled by default except opt-in `pkiRelay`).
  - Added `GET /admin/services` and `PUT /admin/services` (single or batch updates, `enabled: null` reset to env/default, read-only token enforcement, `service.toggled` audit/webhook events, and host lock enforcement for `disableMailAutoReply`).
  - Added compact collapsible **Service Toggles** directly in the `/admin` left navigation menu rail plus a dedicated **Services** panel for instant toggling with zero restart required.
  - Gated disabled HTTP routes (returning `503 { error: "service disabled", service }`, `404` when `pkiRelay` is off, and preserving `403` when Cloud locks `mailAutoReply`), resumable `/uploads` targets, WebSocket room joins (`huddle`/`planroom`, `draftSpace`, `sheet:*`), and the live `mailAutoReply` background poller.
  - Advertised live `services` flags on `GET /info` and `GET /admin/state`.

## 0.2.16

### Added
- **Self-hosted 24/7 Mail Auto-Reply (`/mail/auto-reply*`) for Amalgative Mail `v0.2.32+`:**
  - Added `GET /mail/auto-reply?email=…`, `PUT /mail/auto-reply`, `DELETE /mail/auto-reply?email=…`, and `POST /mail/auto-reply/reset-log`, authenticated by vouched `ams_...` session or admin bearer and scoped per authenticated owner + email (`401` if unauthenticated).
  - Stored per-account IMAP/SMTP passwords encrypted at rest with **AES-256-GCM** using an HKDF-derived key bound via AAD to `(ownerId, email, protocol)`. Passwords are optional on `PUT` (preserving existing encrypted credentials) and never returned in responses or logged in errors.
  - Added a read-only IMAP4rev1 poller (`EXAMINE INBOX`, `BODY.PEEK[HEADER]`, implicit TLS or mandatory `STARTTLS`) and RFC 3834 loop-prevention worker with `[startUtc, endUtc]` windowing, `enabledAt - 60s` and 7-day retroactive guards, `contactsOnly` allowlist filtering, per-sender cooldown deduplication (`1..90` days), and `Auto-Submitted: auto-replied` / `X-Auto-Response-Suppress: All` headers.
  - Added `disableMailAutoReply` extension hook (returning `403` on multi-tenant Cloud deployments so Cloud never stores raw mailbox credentials) and `mailIntegration.autoReply` on `GET /info`.

## 0.2.15

### Added & Improved
- **Sequence schedule milestones & deadlines in CalDAV (`/caldav/team/`):** Read-only CalDAV now synthesizes deterministic VEVENT entries (`amalgative-seq-<hash>@amalgative`) from persisted Sequence sheet snapshots for rows with start, finish, due, or milestone dates (supporting both all-day `VALUE=DATE` and UTC timestamp events).
- **`/admin` Mail Shares panel:** Added `GET /admin/mail-shares` and `DELETE /admin/mail-shares/:id` (with `mailshare.revoked` audit & webhook events) plus a **Mail Shares** card in `/admin` under **Plan Rooms & Draft Spaces** to inspect active `data/mail-shares/` links, copy download URLs, and revoke shares.
- **Unified `spaces` list on `GET /me/spaces`:** Added a flat `spaces` array (`{ id, kind, label, role }`) alongside `planrooms` and `draftSpaces` to match Amalgative Sequence `v0.9.40`'s `fetchMySpaces` client.
- **Async storage quota extension hook:** `UploadServiceDeps.checkStorageQuota` and `SelfHostedExtensions.checkStorageQuota` now support async callbacks so hosts can enforce dynamic per-tenant storage caps on `/uploads`.
- **Release CI Node 24 alignment:** Upgraded `actions/upload-artifact` (`v7`), `actions/download-artifact` (`v8`), and `docker/*` release actions (`v4`/`v6`/`v7`) to clear Node 20 deprecation warnings.

## 0.2.14

### Added & Hardened
- **Amalgative Mail integration (`X-Amalgative-*` headers, `/me/spaces`, `/mail-shares/`, CalDAV/CardDAV):**
  - Added CRLF-sanitized `buildAmalgativeHeaders` emitting `X-Amalgative-Kind`, `X-Amalgative-Server`, `X-Amalgative-Open-Uri`, and `X-Amalgative-Resource-Id` on outbound Huddle and Signing Request invite emails.
  - Added `mail-share` target to resumable `/uploads*` (authenticated by valid `ams_...` session or admin bearer, with 14-day TTL and automatic expiration sweep) and `GET /mail-shares/:id`.
  - Allowed vouched `ams_...` session authentication on Plan Room and Draft Space attachment uploads (`asRole`) and filtered `GET /me/spaces` so non-admins only see open, hosted, or invited spaces.
  - Added `sign_request` and `mail_thread` kinds to `GET /open/resource`, allowed optional `documentSha256` on `POST /sign-requests`, and advertised `mailIntegration` on `GET /info`.
  - Added read-only RFC 6764 `/.well-known/{caldav,carddav}`, `/caldav/team/`, and `/carddav/directory/` endpoints (with `current-user-privilege-set`, `sync-token`, and optional `extraDirectoryMembers` extension hook).

## 0.2.13

### Added
- **Admin visibility for Signing Envelopes & Active Resumable Uploads:** Added `GET /admin/sign-requests`, `DELETE /admin/sign-requests/:id`, `GET /admin/uploads`, and `DELETE /admin/uploads/:id` alongside matching `/admin` cards under **Plan Rooms & Draft Spaces** to inspect, copy signer links, delete envelopes, and abort stalled uploads.
- **Cross-app deep-link handoff (`GET /open/resource`):** Added a self-contained HTML launcher at `/open/resource?kind=...&id=...` generating both universal `amalgative://open` URIs and app-specific protocol links (`amalgative-redline://`, `amalgative-draft://`, `amalgative-sequence://`), advertised as `deepLinks` on `GET /info`.
- **Expanded outbound webhook events:** Added `draft.push`, `draft.branch`, `signrequest.created`, `signrequest.updated`, `signrequest.completed`, `signrequest.deleted`, and `upload.aborted` to `WEBHOOK_EVENTS` and wired live emission from `ws-host` domain events and admin/envelope routes.
- **Service CLI polish & fault-injection suite:** Extended `amalgative-server service` across `install.sh` (Linux `systemd` / macOS `launchd` with `bootstrap`/`bootout`) and `install.ps1` (Windows Scheduled Tasks) with `start`, `stop`, and `logs`, and added `apps/self-hosted/test/soakFaults.test.ts`.

## 0.2.12

### Added
- **Self-hosted multi-signer signature request envelopes (Redline `0.9.23`):** Added durable SQLite-backed `sign_requests` routes (`POST /sign-requests`, `GET /sign-requests`, `GET /sign-requests/:id`, `POST /sign-requests/:id/events`, `DELETE /sign-requests/:id`) with sequential turn enforcement (`409 not_current_signer`), monotonic status guards (`409 status_regression`), per-signer token authentication, optional SMTP invite emails, webhooks, and the self-contained `GET /open/sign` handoff page. Advertised as `signRequests: { enabled: true }` on `GET /info`.
- **Protocol & storage `1.0` freeze audit + Wave C/D sync test:** Added `apps/self-hosted/test/protocolFreeze.test.ts` locking `PROTOCOL_VERSION`, `SCHEMA_VERSION`, `SHEET_SCHEMA_VERSION`, `/info`, OpenAPI endpoints, and SQLite durability/backup/offload/GC round-trips, plus a live two-client test in `crossSuite.e2e.test.ts` verifying Sequence Wave C/D `resourceCalendar` presentation & Pin-Up vote sync.
- **Unified `service` & `update --check` CLI:** Extended `install.sh` and `install.ps1` wrappers with `VERSION` tracking, `amalgative-server update --check`, and `amalgative-server service install|status|restart|uninstall` across Linux (`systemd --user`), macOS (`launchd`), and Windows Scheduled Tasks.

## 0.2.11

### Added
- **Native Linux `.deb` / `.rpm` packaging & Windows installer CI:** Added pure-Node `.deb` builder and `.rpm` spec generator (`tools/package-linux.mjs`), automated `.deb` and `.rpm` release assets in `.github/workflows/release.yml`, optional `publish-package-managers` release job (Homebrew tap / Scoop bucket), and `windows-installer-smoke` (`tools/smoke-install-win.ps1`) in `.github/workflows/gate.yml`.
- **Resumable chunked uploads (`/uploads*`):** Added disk-backed resumable upload endpoints (`POST /uploads`, `GET /uploads/:id`, `PATCH /uploads/:id` with `X-Upload-Offset`/`Content-Range` and `409` offset mismatch recovery, `POST /uploads/:id/commit` with SHA-256 verification, and `DELETE /uploads/:id`) for large Huddle, Plan Room, and Draft Space XREF uploads, with restart recovery and 24-hour expiration sweeps.
- **External blob garbage collection & hard storage quota cap:** Added `DiskBlobStore.listFilesSync()`, `SqliteStore.gcExternalBlobs()`, `doctor.mjs gc-blobs`, `POST /admin/blobs/gc` with a **Clean orphan blobs** button in `/admin`, and optional `AMED_MAX_STORAGE_MB` quota enforcement (`413` with reason) on Huddle, Plan Room, and Draft Space uploads.
- **`amalgative://connect` URI & client handoff:** Added `connectUri` (`amalgative://connect?url=...`), mDNS service hints, and `resumableUploads` metadata to `GET /info`, updated the `/admin` Connect / QR modal to display and QR-encode `amalgative://connect`, and documented client integration in `docs/CLIENT_INTEGRATION.md`.

## 0.2.10

### Added & Hardened
- **Scoped admin tokens (`admin-readonly` & `admin-ops`) with audit attribution:** Added `GET`/`POST /admin/admin-tokens` and `POST /admin/admin-tokens/revoke` (root `AMED_ADMIN_TOKEN` only), allowing read-only tokens to monitor `/admin/state` and scrape `/metrics` (`403` on writes) and ops tokens to perform day-to-day operations with `admin:<label>` operator attribution in `/admin/audit`.
- **Backup verification & staged database restore:** Added `POST /admin/backups/verify` (`PRAGMA integrity_check` + core table validation) and `POST /admin/backups/stage-restore` (`confirm: "RESTORE"`), which takes an automatic pre-restore safety snapshot, stages `rooms.db.pending-restore`, and cleanly swaps it into place at startup before opening `SqliteStore`.
- **Self-updater CLI & native package manifests:** Added `amalgative-server update|upgrade`, `--from-dir` / `-FromDir` local SHA-256 verified installs + service restart hooks in `install.sh` / `install.ps1`, and automated Homebrew (`amalgative-server.rb`) and Scoop (`amalgative-server.scoop.json`) manifest generation in `tools/package-server.mjs` and `.github/workflows/release.yml`.
- **Security hardening, compatibility matrix & CI smoke/soak suite:** Enforced bounded memory on `LinkRateLimiter` (`maxEntries = 50_000`), expanded IPv6/NAT64/6to4/shorthand-IPv4 SSRF defenses, disabled HTTP 3xx webhook redirects (`redirect: "manual"`), added `docs/COMPATIBILITY.md`, `apps/self-hosted/test/securityHardening.test.ts`, `apps/self-hosted/test/concurrencySoak.e2e.test.ts`, `tools/smoke-install.mjs`, and `installer-smoke` in `.github/workflows/gate.yml`.

## 0.2.9

### Added
- **One-line OS installers & bundled `doctor` CLI:** Added `infra/install/install.sh` (Linux/macOS with optional `--service` for `systemd --user` / `launchd` and `amalgative-server` CLI wrapper) and `infra/install/install.ps1` (Windows PowerShell with SHA-256 checksum verification, backup-before-upgrade, and `server.env`/`data/` preservation). Standalone release ZIPs and Docker images now bundle compiled `doctor.mjs` with `doctor.sh` / `doctor.cmd` wrappers.
- **Turnkey Auto-HTTPS Docker Compose:** Added `apps/self-hosted/docker-compose.https.yml` pairing `ghcr.io/amalgative/server:latest` with Caddy automatic Let's Encrypt TLS (`AMED_BLOB_DIR`, `AMED_PKI_RELAY=1`, and scheduled backups pre-wired).
- **Backup Manager, One-Click Blob Offload & Live Logs/SSE (`/admin`):** Added `GET /admin/backups`, `POST /admin/backups/create`, `GET /admin/backups/download`, `POST /admin/backups/delete`, `POST /admin/blobs/offload`, `GET /admin/logs`, and authenticated SSE `GET /admin/events` to stream live server logs, audit events, and room updates directly in `/admin`.
- **In-Browser Settings Editor & Provisioning:** Added `GET`/`PUT /admin/settings` (`Settings` tab in `/admin`) for allowlisted `server.env` configuration (`0600` atomic write, write-only secrets, newline-injection protection) alongside **+ New Huddle**, **+ New Plan Room**, and **+ New Draft Space** provisioning dialogs in `/admin`.
- **LAN mDNS Discovery & Connect / QR Modal:** Added optional `AMED_MDNS=1` multicast DNS responder (`_amalgative._tcp.local`) and a **Connect / QR** dialog in `/admin` with an inline SVG QR code and copyable HTTP/WS/PKI/Login URLs.

## 0.2.8

### Changed & Added
- **Amalgative Workbench `/admin` & `/login` UI overhaul:** Replaced the narrow card-and-wrapping-tab layout with a full-bleed desktop-style workbench matching Amalgative Redline, Draft, and Sequence:
  - **Shared Dark / Light / OLED themes:** Exact Amalgative Dark (`#0f1013` / `#16181d` / `#1c1f26`), Light (`#eef1f5` / `#ffffff` / `#e7ebf1`), and OLED (`#000000`) palettes with an in-memory theme switcher in the top bar (zero persistent browser storage writes).
  - **Left vertical navigation rail & quick-jump bar:** Single-line grouped sections with SVG icons, live counts, `/` hotkey global view filter, and quick actions (`/login`, hot backup, diagnostics).
  - **Fleshed-out Overview & Contextual Right Inspector:** Added clickable 6-tile KPI summary cards, a visual **Storage & Blob Footprint** breakdown bar (`rooms.db` vs `AMED_BLOB_DIR`), **Recent Audit Activity** preview, interactive row selection feeding a live **Contextual Inspector** (or Server Topology overview), Huddle state filter pills, Audit JSON export + pagination, and a docked **Bottom Status Bar** with service pills (`Mail`, `PKI`, `Auth`) and copyable endpoint URL.
- **Unified `/login` sign-in portal:** Updated `GET /login` to use the same top chrome bar, Dark/Light/OLED theme toggle, sharp workbench card geometry, and bottom status line.

## 0.2.7

### Added
- **Inline-to-disk blob migration (`tools/doctor.mjs offload-blobs` & `SqliteStore.offloadInlineBlobs`):** Added a safe migration command (`npm run doctor -- offload-blobs --data-dir ... --blob-dir ... [--dry-run]`) that moves legacy inline SQLite `blobs` rows into `AMED_BLOB_DIR` (`DiskBlobStore`) and runs `PRAGMA wal_checkpoint(TRUNCATE); VACUUM;` to reclaim SQLite file size.
- **Improved `doctor` CLI flags & storage visibility:** Added `--data-dir`, `--blob-dir`, `--out`, `--from`, and `--dry-run` flags alongside `blobs` / `blob_external` table counts and `blob_storage` reporting in `runDoctor`.

## 0.2.6

### Added
- **Local external blob storage (`DiskBlobStore` / `AMED_BLOB_DIR`):** Added atomic content-hashed `DiskBlobStore` in `@amalgative/storage` and `SqliteStore(..., { blobDir })` support (`blob_external` table) so self-hosted deployments can keep large Huddle PDFs, Plan Room versions/markup sets, and Draft Space XREF assets outside `rooms.db` while retaining seamless read-through for pre-existing inline SQLite blobs.
- **Storage footprint & host composition hooks:** Added `SqliteStore.blobStats()` (`inlineCount`, `inlineBytes`, `externalCount`, `externalBytes`) plus `blobDir` / `blobDirBytes` reporting to `GET /admin/state` and `GET /admin/diagnostics`, and exposed optional `extraCapabilities` (`GET /info`) and `handleExtraHttp` hooks on `SelfHostedExtensions`.

## 0.2.5

### Added
- **OIDC claims policy interface (`@amalgative/protocol`):** Added `OidcClaims`, `ClaimsMappingContext`, `ClaimsMappingDecision`, and `ClaimsRoleMapper`, wired into `apps/self-hosted` OIDC callback verification via optional `SelfHostedExtensions.claimsMapper` so external identity policy mappers can enforce claim/group access and sync roles without altering default self-hosted behavior.
- **Unified `BlobStore` storage contract (`@amalgative/storage`):** Added `BlobMeta`, `BlobStore`, `MemoryBlobStore`, and `blobStoreFromS3` alongside `SqliteStore.asBlobStore()`, `SqliteStore.headBlob()`, `SqliteStore.deleteBlob()`, and optional `head` / `delete` / `presignGet` methods on `S3Like`, `FakeS3`, and `CloudStore`.
- **Room & server domain event hooks (`@amalgative/ws-host`, `apps/self-hosted`, `apps/cloud-session-server`):** Exported `RoomDomainEvent` (`chat.message`, `comment.ops`, `draft.push`, `draft.branch`) and `ServerDomainEvent` with error-isolated `onRoomEvent` / `onServerEvent` listeners for downstream activity feeds and mention routing.

## 0.2.4

### Added & Fixed
- **Live cross-suite client verification & expanded drift guards:** Added `apps/self-hosted/test/crossSuite.e2e.test.ts` running the actual **Redline** (`serverAuthClient.ts`), **Draft** (`draftSpacesClient.ts` + `serverAuth.ts`), and **Sequence** (`serverInfo.ts` + `permissionsApi.ts`) client modules end-to-end against a booted server, and added couplings `(14)`–`(16)` to `packages/protocol/test/vendorDrift.test.ts`.
- **Auth & diagnostics parity fixes:** `POST /auth/email/start` now returns both `expiresInSec` (Redline) and `expiresAt` (Draft/Sequence), and `GET /admin/diagnostics` reads `draftSpaces.length` accurately.
- **Linux & Windows ARM64 standalone ZIPs:** Extended `tools/package-server.mjs` (and release bundles) to build `linux-arm64` and `windows-arm64` alongside `windows-x64`, `macos-arm64`, `macos-x64`, and `linux-x64`.
- **Cloud control-plane & session-server parity:** Added `GET /info` to both cloud servers, constant-time `timingSafeEqual` operator auth on `cloud-control-plane`, graceful WS `1001` (`server_shutdown`) drain on `cloud-session-server`, and `SIGINT`/`SIGTERM` handlers on both.

## 0.2.3

### Added
- **Graceful shutdown & SQLite maintenance:** Clean `1001` (`server_shutdown`) WebSocket drain, `SIGTERM`/`SIGINT` handling for source as well as packaged runs, `PRAGMA wal_checkpoint(TRUNCATE)` on close, and periodic SQLite maintenance (`AMED_AUDIT_RETENTION_DAYS`, default `90`) pruning expired challenges, aged sessions, and old audit rows.
- **Server Readiness & Diagnostics Bundle:** Overview tab in `/admin` now shows a live **Server Readiness** checklist (`TLS`, `Admin token`, `Identity`, `Email`, `SQLite backups`, `Storage footprint`), and `GET /admin/diagnostics` downloads a redacted diagnostics JSON bundle with `PRAGMA quick_check`.
- **`/login` self-service sessions & desktop handoff:** Authenticated users on `GET /login` can inspect their active sessions, call `POST /auth/logout-others` ("Sign out other devices"), and use a validated `app_redirect` handoff back to desktop Amalgative apps.
- **`tools/setup.mjs` (`npm run setup`):** Interactive and `--non-interactive` setup wizard generating `0600` `.env` files with random `AMED_ADMIN_TOKEN` / `AMED_HOST_CODE`.
- **OpenAPI 3.1 contract (`docs/openapi.yaml`):** Machine-readable API specification covering HTTP & admin endpoints, tested against `package.json` version.
- **Modular HTTP route handlers & CI Docker smoke test:** Extracted `apps/self-hosted/src/routes/` (`admin.ts`, `auth.ts`, `draftSpace.ts`, `httpUtils.ts`, `mcp.ts`, `planroom.ts`) and added live Docker HTTP + WebSocket smoke tests to `gate.yml` and `release.yml`.

## 0.2.2

### Added
- **Built-in `/login` page:** Self-contained sign-in page for Email 6-digit OTP and OIDC SSO that displays the issued `ams_...` session token with copy & sign-out controls (zero external assets, never stored in browser storage).
- **Security headers & admin rate limiting:** Defensive HTTP headers (`Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`) on `/admin` and `/login`, constant-time `timingSafeEqual` bearer comparison, and per-IP failed `/admin/*` rate limiting (429 after 15 misses/min).
- **`tools/doctor.mjs` CLI & backup/restore verifier:** Offline health & environment check (`npm run doctor -- check`), hot `VACUUM INTO` backups (`backup`), and integrity-checked restores (`restore`).
- **Concurrency & load tooling:** 24-client multi-product SQLite WAL stress E2E test (`concurrency.e2e.test.ts`) and standalone load benchmark (`tools/bench.mjs`).
- **Full-tab `/admin` Playwright coverage:** Expanded `tools/admin-probe.mjs` across all 6 tabs (Overview, Huddles, Plan Rooms & Draft Spaces, Live Rooms & Members, Links & Workspace Owner Tokens, Hosts & Identity Summary, Diagnostics, Webhooks, and Audit Log).
- **Open-source & operations documentation:** Added `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, and `docs/DEPLOYMENT.md`.

## 0.2.1

### Added
- **Redline collaboration enhancements:** Presenter viewport & cursor follow (`POST /huddles/:id/presenter/at`), real-time `planroomState` WebSocket pushes, Plan Room SMTP email invites, and streamed PDF uploads.
- **Draft Spaces & `VCOMPACT` checkpoints:** Full Draft Spaces HTTP/WS API (`/draft-spaces*`, invites, per-drawing rooms, content-addressed XREF/asset blobs with `ETag`/304) and SQLite-backed `draft_checkpoints`.
- **Sequence owner tokens & durable history:** Scoped `workspace-owner` tokens (`amw_...`) for `/admin/permissions`, `/admin/links*`, and `/workspace/sheets`; durable `sheet_history` pagination (`before`, `hasMore`); deleted-row cell write refusal (`row-deleted`).
- **Opt-in Email OTP / Magic-Link & OIDC SSO:** Revocable `ams_...` sessions (`/auth/*`, `/admin/auth/sessions*`) providing cryptographically vouched `AuthResult.identity` on WebSocket rooms and `POST /mcp`.
- **Operational hardening:** Durable SQLite `audit_log`, SSRF-guarded HMAC-SHA256 outbound webhooks (`/admin/webhooks*`), opt-in Prometheus `GET /metrics`, structured JSON logging (`AMED_LOG_FORMAT=json`), scheduled hot backups, `AMED_STORAGE_WARN_MB` alerts, on-demand `/admin/update-check`, and `infra/service/` templates.
- **Cloud parity:** `cloud-session-server` dynamic-view resolution against live room sheets + `CloudStore` `SheetHistoryStore` and `ChatStore` implementations.

## 0.2.0

### Added
- **Per-product handshake versioning:** `product` and `productSchemaVersion` validation on WebSocket `hello` and `GET /info` capability discovery.
- **Tabbed `/admin` console:** Multi-tab console (`Overview`, `Huddles`, `Plan Rooms`, `Live Rooms & Members`, `Links & Permissions`, `Hosts & Access`, `Email & Diagnostics`), SQLite `VACUUM INTO` hot backups (`POST /admin/backup`), chat export/clear (`/admin/chat*`), and live `AMED_PKI_RELAY` diagnostics.
- **HTTPS reverse proxy templates:** Turnkey Caddy (`Caddyfile`), Nginx (`nginx.conf`), and Tailscale Serve guide under `infra/proxy/`.

## 0.1.0

### Added
- Initial Apache-2.0 open-source release of Amalgative Server for Amalgative Redline, Draft, and Sequence (`self-hosted`, `cloud-control-plane`, `cloud-session-server`, and shared `@amalgative/*` protocol/sync/storage packages).
