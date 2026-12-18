# Amalgative Server `0.2.x` Compatibility Matrix & Hardening Notes

Amalgative Server `0.2.x` maintains backwards-compatible HTTP and WebSocket contracts across **Amalgative Redline**, **Amalgative Draft**, and **Amalgative Sequence**.

## 1. Protocol & Wire Versions (`packages/protocol`)

| Component | Constant / Contract | Version | Verified Coupling |
|---|---|---|---|
| WebSocket Envelope | `PROTOCOL_VERSION` (`packages/protocol/src/messages.ts`) | `1` | Exact match required on `hello` |
| Redline Markups | `SCHEMA_VERSION` (`packages/protocol/src/markup.ts`) | `1.0.0` | Redline live collaboration rooms (`doc:...`) |
| Redline Huddles | `HUDDLE_SCHEMA_VERSION` (`packages/protocol/src/huddle.ts`) | `1.3.0` | Redline Huddle HTTP + WS workflows |
| Redline Plan Rooms | `PLANROOM_SCHEMA_VERSION` (`packages/protocol/src/planroom.ts`) | `1.0.0` | Check-out / check-in, share links, offline tickets |
| Draft Collaborator | `DRAFT_SCHEMA_VERSION` (`packages/protocol/src/draft.ts`) | `1.4.0` | Draft Spaces (`dr-...`), branches, pushes, XREF assets |
| Sequence Sheets | `SHEET_SCHEMA_VERSION` (`packages/protocol/src/sheet.ts`) | `1.4.0` | Sequence `project:...` schedule sync & derived column checks |
| Sequence Permissions | `PERMISSION_SCHEMA_VERSION` / `PERMISSION_MODEL_SCHEMA_VERSION` | `1.0.0` / `1.1.0` | Row/column grant narrowing |
| Sequence Comments & History | `COMMENT_SCHEMA_VERSION` / `HISTORY_SCHEMA_VERSION` | `1.0.0` | Comment threads & history pagination (`HISTORY_PAGE = 500`) |
| Published Links | `PUBLISHED_LINK_SCHEMA_VERSION` | `1.2.0` | Frozen static exports (`/p/`, `/d/`, `/s/`) |

Drift against sibling desktop/web repositories is enforced by `packages/protocol/test/vendorDrift.test.ts` (`17/17` couplings).

## 2. Client Compatibility Matrix

| Product | Supported Client Series | Protocol Room Scope | Optional Server Features |
|---|---|---|---|
| **Amalgative Redline** | `0.9.x` | `doc:<projectId>/<docId>` | `/pki/{tsa,ocsp,crl,aia}` Web PKI CORS relay (`AMED_PKI_RELAY=1`), `AMED_BLOB_DIR` PDF offload |
| **Amalgative Draft** | `0.5.x` | `doc:<projectId>/<docId>` + `/draft-spaces/*` | SHA-256 deduplicated XREF assets (`?sha256=...`), branch/push sync |
| **Amalgative Sequence** | `0.6.x` – `0.7.x` | `project:<projectId>` | Derived-column write enforcement, scoped workspace owner tokens, `/mcp` Remote MCP |

## 3. HTTP API & Capability Negotiation

- All `0.2.x` self-hosted routes are documented in `docs/openapi.yaml` (OpenAPI 3.1).
- `GET /info` exposes server capabilities (`version`, `huddles`, `planrooms`, `draftSpaces`, `pkiRelay`, `auth`, `mdns`, `blobStore`, and optional additive `capabilities.cloud`).
- Clients should treat unknown fields on `GET /info` and WebSocket frames as additive (`schemaCompatible` allows same major version).

## 4. Security & Resource Limits

- **WebSocket Abuse Guards (`packages/ws-host`):** `512 KiB` max frame (`1009` close on overflow), `500` ops per batch, `200` ops/sec sustained rate limit per client.
- **Rate Limiter Memory Bound (`packages/storage`):** `LinkRateLimiter` enforces a hard `maxEntries` cap (`50,000` default) with expiration sweep + FIFO eviction so token-spray attacks cannot exhaust heap.
- **SSRF Defenses (`pkiRelay.ts`, `webhooks.ts`):** Blocks RFC 1918, loopback, link-local, CGNAT, multicast, `.local`/`.internal`, IPv6 `::1`, `fc00::/7`, `fe80::/10`, `fec0::/10`, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), discard (`100::/64`), and shorthand/octal/hex IPv4 literals. Webhooks disable HTTP redirects (`redirect: "manual"`).
- **Scoped Admin & Workspace Tokens:** `admin-readonly`, `admin-ops`, and `workspace-owner` tokens store only SHA-256 hashes in SQLite and record operator attribution in the durable audit log.
