# Client integration guide

Amalgative Server (`@amalgative/*`, Apache-2.0 open source) is the shared backend for **Amalgative Redline**, **Amalgative Draft**, and **Amalgative Sequence**. No license key, activation, or expiry timer is required on self-hosted instances.

---

## 1. Server discovery (`GET /info`) & Auth configuration (`GET /auth/config`)

Before connecting over WebSocket, clients can inspect server capabilities over HTTP:

- `GET /info` returns `{ name, version, build, rooms, license: "Apache-2.0", adminConfigured, connectUri, pkiRelay: { enabled }, mdns: { enabled, service }, resumableUploads: { enabled, endpoint, maxChunkBytes }, auth, schemas }`, where `schemas` lists expected schema versions per product (`{ protocol, redline, sequence, draft, huddle, planroom }`).
- **One-Click Connect URI (`amalgative://connect`):** `/info.connectUri` and the `/admin` **Connect / QR** dialog emit `amalgative://connect?url=<baseUrl>[&pki=/pki]`. Desktop/web clients handling this scheme configure the server base URL and (when `pki` is present) automatically point Web PKI revocation/TSA calls at `<baseUrl>/pki`.
- **LAN mDNS Discovery (`AMED_MDNS=1`):** When enabled, the server answers multicast DNS queries for `_amalgative._tcp.local` with TXT records (`v=<version>`, `path=/`, `pki=1|0`).
- **Chunked / Resumable Uploads (`/uploads`):**
  1. `POST /uploads` (`Authorization: Bearer <ticket>`, JSON `{ target: "huddle" | "planroom" | "planroom-checkin" | "draft-asset", targetId, docId?, fileId?, folder?, name?, pages?, note?, contentType?, totalBytes, sha256 }`) -> `201 { uploadId, chunkSize: 4194304, maxChunkBytes: 8388608, offset: 0, totalBytes, expiresAt }` (or `413 { reason }` if over `AMED_MAX_PDF_MB` / `AMED_MAX_STORAGE_MB`).
  2. `PATCH /uploads/:uploadId` (raw bytes, `X-Upload-Offset: <start>` or `Content-Range: bytes <start>-<end>/<total>`) -> `200 { uploadId, offset, totalBytes }` (or `409 { reason, expectedOffset }` to resume cleanly).
  3. `GET /uploads/:uploadId` returns `{ uploadId, offset, totalBytes, complete }` for reconnect recovery.
  4. `POST /uploads/:uploadId/commit` verifies full length + SHA-256 (`422` on mismatch) and commits atomically into the target Huddle, Plan Room, or Draft Space. `DELETE /uploads/:uploadId` aborts and cleans up staging files.
- `GET /auth/config` returns `{ mode, emailEnabled, oidcEnabled, oidcIssuer, allowedDomains, sessionTtlHours, legacyJoinAllowed }`.
  - When `mode === "off"` (default LAN mode), prompt for a join code (`hello.token`) or allow open LAN connections.
  - When `emailEnabled` or `oidcEnabled` is true, present sign-in buttons (Email OTP / Magic-Link and/or OIDC SSO) that mint a vouched `ams_...` bearer token. See [IDENTITY.md](IDENTITY.md).

---

## 2. WebSocket Handshake (`hello`)

Connect to `ws(s)://<host>:<port>`. Send `hello` as the first frame (`packages/protocol/src/messages.ts`):

```jsonc
{
  "t": "hello",
  "protocol": 1,
  "schemaVersion": "1.0.0",
  "product": "redline",             // optional: "redline" | "sequence" | "draft"
  "productSchemaVersion": "1.4.0",  // checked cleanly against product schema if sent
  "room": "doc:proj1/d1",           // doc:<project>/<doc> or project:<id>
  "clientId": "<uuid>",
  "token": "<code|ams_token|ticket>",
  "identity": "ada@firm.example",   // overridden by vouched ams_... / ticket identity when present
  "presence": { "name": "Ada", "color": "#3aa" },
  "since": 42                       // optional reconnect cursor from last received clock
}
```

- **Replies:** `welcome` (full narrowed snapshot + member roster + `clock`), or reconnect `op` / `sheetOp` deltas since `since`.
- **Chat:** Send `{ t: "chatSend", ... }`, paginate `{ t: "chatHistoryReq", before?, limit? }`, and render `chatOp` / `chatHistory`.
- **Errors:** `error { code, message, fatal }`. Stop auto-retrying on `fatal: true` (`unauthorized`, `schema_mismatch`, `room_full`, `seat_limit`, `huddle_purged`).

---

## 3. Product-Specific Integration

### 3.1 Amalgative Redline
- **Markup sync:** `op` (`put`, `delete`, `layers`, `pages`) using Lamport clocks (`max(seen) + 1`).
- **Huddles (`docs/HUDDLE.md`):** `POST /huddles`, `POST /huddles/join` -> scoped ticket (`project:<huddleId>` control room + `doc:<huddleId>/<docId>` rooms).
  - Presenter viewport follow: `POST /huddles/:id/presenter/at` now carries optional `{ docId, page, viewport: { zoom, x, y, fit? } }` broadcast in `huddleState`.
- **Plan Rooms (`docs/PLANROOM.md`):** Control room `project:<planroomId>` pushes real-time `planroomState` frames whenever files, checkouts, versions, folders, or reviews change; `POST /planrooms/:id/invites` supports `{ email, role, send?, code? }`.
- **Web PKI CORS Relay (optional):** When `/info` reports `pkiRelay.enabled: true`, route browser OCSP/CRL/AIA/TSA requests through `/pki/{ocsp,crl,aia,tsa}?target=...`.
- **Multi-Signer Envelopes (`v0.2.12`):** When `/info` reports `signRequests.enabled: true`, persist Redline `0.9.23` `SignatureRequestEnvelope` workflows via `POST /sign-requests` (returns `manageKey`, `shareUrl`, `signerTokens`, `signerUrls`; optional `sendInvites: true` emails eligible signers when SMTP is ready), `GET /sign-requests/:id`, `POST /sign-requests/:id/events` (sequential turn + monotonic status guards), `DELETE /sign-requests/:id`, and the `GET /open/sign` HTML handoff page.

### 3.2 Amalgative Draft
- **Delta log branching & `VCOMPACT` checkpoints (`packages/protocol/src/draft.ts`):**
  - Exchange `draftPush`, `draftBranch` (`{ name, from, forkSeq }`), `draftPull`, `draftIdReq` (`draftTag`), and `draftCheckpoint` (`kind: "VCOMPACT"` compaction markers persisted in SQLite `draft_checkpoints`).
- **Full Draft Spaces (`packages/protocol/src/draftSpaces.ts`):**
  - Create & join project spaces (`POST /draft-spaces`, `POST /draft-spaces/join`), manage invites (`/draft-spaces/:id/invites*`), create drawing rooms (`POST /draft-spaces/:id/drawings`), and upload/download XREF & asset blobs (`PUT /draft-spaces/:id/assets`, `GET /draft-spaces/:id/assets/:assetId` with `ETag` / `If-None-Match` 304 caching).

### 3.3 Amalgative Sequence
- **Schedule sync & derived columns (`packages/protocol/src/sheet.ts`):**
  - Declare derived columns on join via `sheetColumns`; send `sheetOp` batches (`cell`, `row`, `rowDelete`, `column`, `calendar`, `recurrence`, `scenario`) and `commentOp`.
  - Server enforces workspace permissions, `derived-column`, `column-deleted`, `row-deleted`, and `not-sharer` (verified against vouched identity when available).
- **Paginated Durable History:** Send `sheetHistoryReq { sheetId, limit?, before? }`; server replies with `sheetHistory { sheetId, entries, total, hasMore }` narrowed to the reader's grant.
- **Workspace Owner Tokens & Room Discovery:**
  - Server admins mint project-lead tokens via `POST /admin/owner-tokens` so Sequence PMs can call `PUT /admin/permissions`, `/admin/links*`, and `GET /workspace/sheets` without holding `AMED_ADMIN_TOKEN`.

---

## 4. Remote MCP (`POST /mcp`)

Self-hosted exposes a JSON-RPC 2.0 MCP endpoint at `POST /mcp` (`initialize`, `tools/list`, `tools/call` for `sheet.permissions`, `sheet.readSnapshot`, `sheet.writeCell`):
- **Preferred user auth:** `Authorization: Bearer <ams_session_token>` resolves grants strictly from the vouched signed-in identity (`x-amalgative-identity` is ignored).
- **Service/admin auth:** `Authorization: Bearer <AMED_ADMIN_TOKEN>` with optional `x-amalgative-identity`.

---

## 5. Cloud Mode (`cloud-control-plane` + `cloud-session-server`)

1. `POST {controlPlane}/rooms/{room}/route { tenantId, seatKey, identity?, role? }` -> `{ sessionUrl, ticket }`.
2. Connect WebSocket to `sessionUrl` with `hello.token = ticket`.
3. `cloud-session-server` resolves both workspace member roles and `@amalgative/protocol` dynamic views against live room sheet state while keeping non-member viewers exempt from paid seat limits.
