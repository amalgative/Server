# Amalgative Server

Open-source collaboration server for **Amalgative Redline** (`github.com/amalgative/Redline`), Amalgative Draft, and Amalgative Sequence, licensed under the **Apache License 2.0**.

Run it on your own machine, LAN host, server, or container to host live multi-user reviews without cloud lock-in, license keys, or expiry dates.

## What It Provides

- **Self-hosted server (`apps/self-hosted`):** Single Node.js process with SQLite storage for rooms, PDFs, markups, and metadata.
  - **Huddles:** Live multi-sheet PDF review sessions with presenter follow-cursor, live peer presence, roles (`host`, `markup`, `view`), offline queue reconciliation, and finished downloadable review packages.
  - **Plan Room:** Persistent shared folders with per-file revisions, check-out / check-in locks, shareable external links, and one-click Huddle launch.
  - **Live Collab Rooms:** Real-time WebSocket (`ws://` / `wss://`) last-writer-wins markup sync with Lamport timestamps and automatic reconnect delta replay.
  - **Admin Console (`/admin`):** Built-in web console for managing host codes, invite-only allowlists, active rooms, Huddles, Plan Rooms, and optional SMTP email notifications.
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

See `.env.example` for all configuration options including TLS (`AMED_TLS_CERT` / `AMED_TLS_KEY`), invite-only allowlists (`AMED_ALLOWLIST_ONLY=1`), SMTP email invites (`AMED_SMTP_URL`), and Tailscale/NAT `AMED_PUBLIC_URL`.

## Docker

A container image configuration is provided at `infra/docker/Dockerfile` (`infra/docker/docker-compose.cloud.yml` for the multi-node topology).

## Repository Layout

```text
packages/
  protocol     versioned wire schema + shared validation (markup, sheet, huddle, planroom)
  sync-core    transport-agnostic LWW room engine (presence, op-log, reconnect delta)
  ws-host      WebSocket transport host & abuse/rate limiting
  storage      RoomStore adapters (memory, sqlite, cloud Postgres/Redis/S3)
  licensing    entitlement & connect ticket helpers (optional for multi-tenant cloud)
apps/
  self-hosted           single-node server + SQLite + Huddles + Plan Room + /admin
  cloud-control-plane   multi-node room routing, tickets, operator console
  cloud-session-server  stateless WebSocket session worker
docs/
  CLIENT_INTEGRATION.md
  HUDDLE.md
  PLANROOM.md
```

## Testing

```bash
npm run typecheck
npm test
```

## License

Licensed under the **Apache License 2.0**. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
