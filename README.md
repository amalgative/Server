# Amalgative Server

Open-source collaboration server for **Amalgative Redline** (`github.com/amalgative/Redline`), **Amalgative Draft**, and **Amalgative Sequence**, licensed under the **Apache License 2.0**.

Run it on your own machine, LAN host, server, or container to host live multi-user collaboration without cloud lock-in, license keys, or expiry dates.

## What It Provides

- **Self-hosted server (`apps/self-hosted`):** Single Node.js process with SQLite storage for rooms, PDFs, markups, CAD delta logs, schedule sheets, and metadata.
  - **Redline Huddles & Plan Room:** Live multi-sheet PDF review sessions (presenter cursor following, roles, offline sync reconciliation, finished review archives) and persistent shared project folders with versioning, check-out/check-in locks, and shareable links.
  - **Draft Multi-User Sync:** Append-only ordered CAD delta chains (`main` and divergent branches), stable per-identity author tags, and client-side conflict resolution.
  - **Sequence Schedule Sync:** Cell/row/column/calendar/recurrence/scenario LWW sync, server-side A5 derived-column enforcement, row/column dynamic-view filtering, comments, and history.
  - **Admin Console (`/admin`):** Tabbed web console with live Server Status bar (uptime, SQLite/storage footprint, copyable server URL, active clients), Huddles, Plan Rooms, Live Rooms & Members, Hosts & Access, and Email & Diagnostics.
  - **Optional Web PKI CORS Relay (`AMED_PKI_RELAY=1`):** Opt-in, SSRF-guarded relay at `/pki/{tsa,ocsp,crl,aia}` so browser clients of Amalgative Redline can perform OCSP, CRL, AIA, and TSA checks without a separate relay service.
- **Scale-out topology (`apps/cloud-control-plane` + `apps/cloud-session-server`):** Rendezvous-hashed routing control plane and stateless WebSocket session servers backed by Postgres, Redis, and S3 (`infra/`).

## Requirements

- **Node.js ≥ 22.6** (uses native TypeScript type stripping and built-in `node:sqlite`)

## Quick Start

```bash
npm install
npm run self-hosted
# Listening on ws://0.0.0.0:8788 (HTTP health check at /health)
```

With Admin Console and Huddle host code enabled:

```bash
AMED_ADMIN_TOKEN=change-me AMED_HOST_CODE=TEAM-CODE npm run self-hosted
# Open http://localhost:8788/admin
```

See `.env.example` for all configuration options including TLS (`AMED_TLS_CERT` / `AMED_TLS_KEY`), invite-only allowlists (`AMED_ALLOWLIST_ONLY=1`), SMTP email invites (`AMED_SMTP_URL`), Tailscale/NAT `AMED_PUBLIC_URL`, and the optional Web PKI CORS relay (`AMED_PKI_RELAY=1`).

## Prebuilt Releases & GHCR

Standalone release ZIP bundles (Windows x64/ARM64, macOS Apple Silicon/Intel, Linux x64/ARM64 — each with a bundled official Node 24 LTS runtime and `SHA256SUMS.txt`) are published on [GitHub Releases](https://github.com/amalgative/Server/releases/latest).

Multi-arch container images (`linux/amd64`, `linux/arm64`) are published to GHCR:

```bash
docker run -d --name amalgative-server \
  -p 8788:8788 \
  -v amed-data:/data \
  ghcr.io/amalgative/server:latest
```

## Docker

Self-hosted Docker Compose:

```bash
docker compose -f apps/self-hosted/docker-compose.yml up -d --build
docker compose -f apps/self-hosted/docker-compose.yml logs
```

On first start, `/data/server.env` is created inside the `amed-data` volume with a generated `AMED_ADMIN_TOKEN` and `AMED_HOST_CODE`. A standalone Dockerfile is at `apps/self-hosted/Dockerfile`, and the multi-node topology is at `infra/docker/Dockerfile` + `infra/docker/docker-compose.cloud.yml`.

## HTTPS Reverse Proxy & Service Wrappers

- **HTTPS & production runbook (`AMED_AUDIT_RETENTION_DAYS`):** For public deployments, `wss://`, and Redline Web's opt-in `/pki` CORS relay, see `infra/proxy/` (`Caddyfile`, `nginx.conf`, Tailscale Serve). For Linux `systemd`, macOS `launchd`, and Windows services, see `infra/service/`. For interactive env generation run `npm run setup`; for health/backup/restore run `npm run doctor`; see [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) and [docs/openapi.yaml](docs/openapi.yaml) for the full runbook and OpenAPI 3.1 contract.

## Optional Identity (Email OTP & OIDC SSO)

By default, Amalgative Server runs in zero-config LAN join-code mode. Teams needing verifiable user accounts can opt into Email OTP / Magic-Link (`AMED_AUTH_EMAIL=1`) and/or OpenID Connect SSO (`AMED_OIDC_ISSUER`, `AMED_OIDC_CLIENT_ID`), or direct users to `GET /login`. See [docs/IDENTITY.md](docs/IDENTITY.md) for setup details and `/admin` session management.

## Repository Layout

```text
packages/
  protocol     versioned wire schema + shared validation (markup, sheet, draft, huddle, planroom)
  sync-core    transport-agnostic room engine (LWW, Draft append logs, presence, reconnect delta)
  ws-host      WebSocket transport host & abuse/rate limiting
  storage      RoomStore adapters (memory, sqlite, cloud Postgres/Redis/S3)
  licensing    entitlement & connect ticket helpers (optional for multi-tenant cloud)
apps/
  self-hosted           single-node server + SQLite + Huddles + Plan Room + /admin + /login + PKI relay
  cloud-control-plane   multi-node room routing, tickets, operator console
  cloud-session-server  stateless WebSocket session worker
docs/
  API.md
  CLIENT_INTEGRATION.md
  DEPLOYMENT.md
  HUDDLE.md
  IDENTITY.md
  PLANROOM.md
  openapi.yaml
tools/
  admin-probe.mjs       Playwright browser + mutation verifier for /admin
  bench.mjs             multi-client WebSocket load generator
  doctor.mjs            SQLite integrity check, hot backup & verified restore CLI
  package-server.mjs    cross-platform release zip bundler (Node 24 LTS)
  publicSnapshot.mjs    clean open-source snapshot exporter & hygiene scanner
  setup.mjs             interactive / scripted .env configuration generator
```

## Testing

```bash
npm run typecheck
npm test
```

## License

Licensed under the **Apache License 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
