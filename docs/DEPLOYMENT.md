# Production Deployment & Operations Runbook

Step-by-step guide to deploying **Amalgative Server** cleanly for a team or firm.

---

## 1. Choose a Deployment Method

- **Docker Compose (fastest):**
  ```bash
  docker compose -f apps/self-hosted/docker-compose.yml up -d --build
  docker compose -f apps/self-hosted/docker-compose.yml logs -f
  ```
  On first boot, `/data/server.env` is generated inside the `amed-data` volume with a random `AMED_ADMIN_TOKEN` and `AMED_HOST_CODE`.
- **Prebuilt Binary ZIP (Linux, macOS, Windows):**
  Download from [GitHub Releases](https://github.com/amalgative/Server/releases/latest), verify `SHA256SUMS.txt`, extract, and start. Install as an OS background service using the templates in [infra/service/](../infra/service/README.md).
- **From Source (Node.js `>=22.6`):**
  ```bash
  npm ci
  npm run self-hosted
  ```

---

## 2. Enable HTTPS (`wss://` & `https://`)

For remote teams, Huddle invite links, OIDC callbacks, or Redline Web's PKI relay, place Amalgative Server behind TLS:
- **Option A (Reverse Proxy):** Copy `infra/proxy/Caddyfile` (automatic Let's Encrypt) or `infra/proxy/nginx.conf` (WebSocket upgrade + 250+ MB upload body limits + proxy buffering off). See [infra/proxy/README.md](../infra/proxy/README.md).
- **Option B (Direct TLS):** Set `AMED_TLS_CERT=/path/to/fullchain.pem` and `AMED_TLS_KEY=/path/to/privkey.pem`.
- **Option C (Tailscale):** Run `tailscale serve https / http://127.0.0.1:8788`.

Set `AMED_PUBLIC_URL=https://collab.firm.example` so emailed Huddle/Plan Room links, Sign-In magic links, and OIDC callbacks use your public hostname.

---

## 3. Configure Email, Identity & Security

- **Admin Console (`/admin`):** Set a strong `AMED_ADMIN_TOKEN`. Keep `/admin` on trusted networks or behind VPN/auth; failed bearer attempts are rate-limited (`429` after 15 misses/min).
- **SMTP Mail:** Configure `AMED_SMTP_URL` (`smtps://...` or STARTTLS `smtp://...`), `AMED_MAIL_FROM`, and `AMED_PUBLIC_URL`. Test delivery from `/admin` → **Email & Diagnostics**.
- **User Identity (`/login`, [IDENTITY.md](IDENTITY.md)):**
  - Set `AMED_AUTH_EMAIL=1` (Email 6-digit OTP & Magic-Link) and/or `AMED_OIDC_ISSUER` + `AMED_OIDC_CLIENT_ID` (SSO).
  - Restrict domains via `AMED_AUTH_ALLOWED_DOMAINS=firm.example`.
  - Use `AMED_AUTH_MODE=optional` during rollout, then `AMED_AUTH_MODE=required` once all clients sign in. Users can obtain tokens right away at `https://collab.firm.example/login`.
- **Web PKI CORS Relay (Redline Web):** Set `AMED_PKI_RELAY=1` and `AMED_PKI_RELAY_ORIGIN=https://redline.firm.example`.

---

## 4. Observability, Webhooks & Backups

- **Prometheus Metrics:** Set `AMED_METRICS=1` (scrape `GET /metrics` with `Authorization: Bearer <AMED_ADMIN_TOKEN>`, or set `AMED_METRICS_PUBLIC=1` inside a private monitoring VPC).
- **Structured Logs:** Set `AMED_LOG_FORMAT=json` for log aggregators (Loki, Datadog, CloudWatch).
- **Outbound Webhooks & Audit Log:** Add HMAC-SHA256 webhooks and inspect the audit trail under `/admin` → **Email & Diagnostics** (or `/admin/audit`, `/admin/webhooks`).
- **Scheduled Hot Backups:** Set `AMED_BACKUP_INTERVAL_HOURS=24` and `AMED_BACKUP_KEEP=14` to rotate consistent SQLite snapshots (`VACUUM INTO`) under `${AMED_DATA_DIR}/backups/`. Set `AMED_BLOB_DIR=/var/lib/amalgative-server/blobs` to store PDFs, Plan Room markup sets, and Draft XREF assets on disk instead of inside `rooms.db` so SQLite backups stay small and fast. Also set `AMED_STORAGE_WARN_MB` to flag disk growth in `/admin/state`.

---

## 5. Health Check, Hot Backup & Disaster Recovery (`tools/doctor.mjs`)

Verify configuration, SQLite `PRAGMA integrity_check`, and row counts at any time:

```bash
AMED_DATA_DIR=/var/lib/amalgative-server npm run doctor
```

Take an offline-safe hot snapshot:

```bash
AMED_DATA_DIR=/var/lib/amalgative-server node tools/doctor.mjs backup /backups/amalgative-$(date +%F).sqlite
```

Verify and restore a snapshot safely (keeps a `.pre-restore-*` backup of the existing DB and clears stale WAL/SHM files):

```bash
# Stop the server first
AMED_DATA_DIR=/var/lib/amalgative-server node tools/doctor.mjs restore /backups/amalgative-2026-12-15.sqlite
# Restart the server
```

Migrate existing inline SQLite blobs into `AMED_BLOB_DIR` and reclaim space via `VACUUM`:

```bash
# Stop the server first, preview with --dry-run, then offload
node tools/doctor.mjs offload-blobs --data-dir /var/lib/amalgative-server --blob-dir /var/lib/amalgative-server/blobs --dry-run
node tools/doctor.mjs offload-blobs --data-dir /var/lib/amalgative-server --blob-dir /var/lib/amalgative-server/blobs
```
