# Client integration guide

For the editor-side collaboration client (built in `amalgative_editor_2`). This
repo is the **server + protocol**; here's exactly what the client wires up.

## 1. Settings ▸ License panel

Fields the panel needs: **email** and **license key**, plus a **Buy license**
button that hides once a valid key is present.

### Verifying a key

A `license` key is **ed25519-signed and verifies OFFLINE** — the client should
bundle the Amalgative **public key** and validate locally (instant, works
offline). Vendor the tiny verifier or copy `packages/licensing/src/keys.ts`
`verify()` + the public PEM. Result gives `{ tier, holder, subject, exp,
licenseClass, updatesUntil }`.

UI logic:
```
const res = verify(enteredKey, AMED_PUBLIC_KEY)
if (res.ok && (res.entitlement.tier !== "trial")) {
  // store the key; hide the "Buy license" button; show holder + tier
} else {
  // keep showing "Buy license"; show res.reason if a key was entered
}
```

The **update window** (personal license = 2 years of updates): pass this build's
release date to gate *new* builds only —
`entitledToVersion(entitlement, THIS_BUILD_RELEASE_MS)`. Old builds always run.

Optional **online check** (a "Check my license" affordance, or when you want
server-side confirmation): `POST {controlPlane}/license/verify { key }` →
`{ ok, active, entitlement }`. Requires the CP to have `AMED_LICENSE_PUBKEY` set.

### Buy button

`POST {controlPlane}/billing/checkout { priceKey, email?, seats? }` →
`{ url, prices }`. Open `url` in the browser. `priceKey` ∈
`amed_license_onetime` | `amed_hosted_monthly` | `amed_hosted_yearly`.
(Currently a stubbed deep link; becomes a Stripe Checkout Session URL later.)

## 2. Connecting to a collaboration

Rooms are scoped: `doc:<projectId>/<docId>` (one document) or
`project:<projectId>` (a workspace). The client dials the server over WebSocket.

### Self-hosted

Connect straight to the host's `ws://host:8788`. The `hello.token` is the **join
code** (server-wide `AMED_JOIN_CODE`, or a per-room code the host minted via
`POST /admin/rooms`). No control-plane.

### Amalgative Cloud

Two steps:
1. `POST {controlPlane}/rooms/{room}/route { tenantId, seatKey }` →
   `{ sessionUrl, ticket }`. `seatKey` = the user's stable id (the seat the meter
   counts). A `402` means no active hosted subscription.
2. Open a WebSocket to `sessionUrl`; put the `ticket` in `hello.token`.

## 3. The WebSocket protocol

All frames are JSON (schemas in `packages/protocol/src/messages.ts`). Handshake:

```jsonc
// client → server, first frame
{ "t": "hello", "protocol": 1, "schemaVersion": "1.0.0",
  "room": "doc:proj1/d1", "clientId": "<uuid>", "token": "<code|ticket>",
  "presence": { "name": "Ada", "color": "#3aa" }, "since": 42 }  // since optional (reconnect)
```

Server replies with either `welcome` (full `snapshot`) or, on a covered
reconnect, an `op` delta. Then:

- **Send a mutation:** one `op` per undoable command —
  `{ "t":"op", "ops":[ { "kind":"put", "docId":"d1", "markup":{…}, "ts":<lamport>, "author":"<uuid>" } ] }`.
  Kinds: `put` (add/replace, LWW by `markup.id`), `delete`, `layers`
  (whole list), `pages` (send the **resulting** page order in `order`).
- **`ts` is a Lamport clock:** keep a local counter; each op's `ts` =
  `max(seen ts) + 1`. Not wall-clock.
- **Receive:** `op` (peers' mutations — apply LWW by id), `presence`
  (`members[]` roster), `pong`, `error` (`{ code, message, fatal }` — on `fatal`
  the socket closes; don't blindly reconnect on `unauthorized`/`schema_mismatch`/
  `seat_limit`).
- **Presence:** `{ "t":"presence", "presence": {…} }` (cursor/page/selection);
  ephemeral, echoed to everyone as the roster.
- **Reconnect:** remember the last `clock` from any server frame; send it as
  `hello.since` to get just the missed ops.

## 4. Conflict model (what the client can rely on)

Last-writer-wins per `(docId, markupId)`: highest `ts` wins, ties break on
`author`. A `delete` tombstones — a late `put` with an older `ts` won't resurrect
it. So the client's optimistic local apply is safe: if it loses a race the server
simply never echoes it, and the winning `put`/`delete` arrives as a normal `op`.

## 5. Huddles (self-hosted, 0.7.3) — `docs/HUDDLE.md` Part A

A Huddle is a review session over several PDFs. The shapes live in
`packages/protocol/src/huddle.ts` (`HUDDLE_SCHEMA_VERSION`); Redline mirrors them
(coupling 11 — **the servers repo owns the shape; change it here first**).

⚠ **A Huddle room is opened by a Huddle TICKET, never by the server join code.** Get one
over HTTP, then pass it as `hello.token`. It lives 10 minutes; join again for a new one
(an open connection is not affected when its ticket expires).

### 5.1 HTTP — every Huddle route takes `Authorization: Bearer <ticket>` unless noted

| Route | Who | What |
|---|---|---|
| `POST /huddles` | admin token, or a body `hostCode` (shared or personal) | Create. Returns `{ huddleId, code, hostKey, state, round }` — ⚠ `code` and `hostKey` are shown ONCE. |
| `POST /huddles/join` | anyone (rate-limited per address) | `{ code, identity, password?, hostKey? }` → `{ huddleId, ticket, role, verified, title, state, round, documents }`. Refusals: `bad-code` 401, `password-required`/`password-wrong` 401, `not-invited` 403, `purged` 410. Passing the `hostKey` makes you the host. |
| `PUT /huddles/:id/documents/:docId?name=` | Manage, host | Raw PDF body (`%PDF-` magic, cap `AMED_MAX_PDF_MB`, default 250). 201; 409 if the id exists — a new version is a NEW document. |
| `GET /huddles/:id/documents/:docId/pdf` | any attendee | The PDF. `ETag` is its sha256 — send `If-None-Match` to skip a re-download. |
| `POST /huddles/:id/documents/:docId/update` | Manage, host | `{ status?: open\|locked\|removed, name?, position? }`. |
| `GET /huddles/:id/invites` | Manage, host | `{ mode, openRole, requireVerification, invites: [{ email, role, invitedAt, verified }] }`. |
| `POST /huddles/:id/invites` | Manage, host | `{ email, role: view\|markup\|manage }` — add, or change a role. ⚠ Granting Manage, or changing/removing a Manage invitee, is the host's alone (403 otherwise). |
| `POST /huddles/:id/invites/remove` | Manage, host | `{ email }` → `{ removed, disconnected: [identity…] }`. In invite mode the person is dropped from every room at once. |
| `POST /huddles/:id/presenter` | Manage, host | `{ identity: string \| null }` — choose the presenter (someone connected NOW) or stop (§63.14). Every `huddleState` then carries `presenter: { name, docId?, page?, followers }`. ⚠ In memory: a restart ends the presentation. A new presenter starts with no followers. |
| `POST /huddles/:id/presenter/at` | the presenter only | `{ docId, page }` — where the presenter is (0.7.3 follows the PAGE). ⚠ 403 for anyone else, the host included: nobody moves the view everyone follows but the person presenting. |
| `POST /huddles/:id/follow` | anyone in the Huddle | `{ following: boolean }` → `{ followers }`. Counted only — the server never moves anyone's screen; following is the client's to do (and to stop, on the follower's own scroll or page change). 409 when nobody presents. Leaving the Huddle stops counting. |
| `POST /huddles/:id/mode` | Manage, host | `{ mode: invite\|open, openRole?, confirm? }`. ⚠ Open → Invite answers **409 `{ wouldDisconnect: [...] }`** until sent again with `confirm: true` — show those names before confirming. |
| `POST /huddles/:id/finish` | host | OPEN → FINISHING. Freezes every document at once and archives it. |
| `POST /huddles/:id/cancel` | host | FINISHING → OPEN, same round. |
| `PUT /huddles/:id/rounds/:n/artifacts/:name` | host | While FINISHING: upload a rendered PDF or the report (name URL-encoded; no `/`, no leading `.`). |
| `POST /huddles/:id/complete` | host | FINISHING → FINISHED with the manifest `{ artifacts: [{ name, kind: annotated\|flattened\|report, sha256, bytes }] }`. ⚠ Every entry is checked against the bytes uploaded under that name; one missing or different answers 409 (`missing` / `mismatch`) and the Huddle STAYS finishing. The retention clock starts here. |
| `POST /huddles/:id/reopen` | host | FINISHED → OPEN as round n+1. Round n stays downloadable. |
| `POST /huddles/:id/retention` | host | `{ days: 1–3650 \| null }`. On a finished Huddle the delete date moves at once. |
| `POST /huddles/:id/delete` | host | Purges now, in any state. Everything then answers `410 purged`. |
| `POST /huddles/:id/links` | host | `{ recipients: [label…], round?, artifacts?: [name…] }` → one link per (recipient, artifact) of a FINISHED round: `{ links: [{ id, recipient, artifact, path, url? }] }`. ⚠ The token is in `path` (`/d/<token>`) and shown ONCE. `url` appears when `AMED_PUBLIC_URL` is set. |
| `GET /huddles/:id/links` · `POST /huddles/:id/links/revoke {id}` | host | List (recipient, artifact, round, access count — never a token) · revoke one person's link without touching anyone else's. |
| `GET /d/<token>` | **no account** — the link is the credential | The artifact, as an attachment. A dead, revoked, or purged link answers the same "no longer available" page. A link lives as long as its Huddle: it survives a reopen and dies with the delete. |
| `GET /huddles/:id/documents/:docId/final?round=n` | any attendee | Round n's frozen snapshot (a `RoomSnapshot`, JSON) — render it over the PDF for either export mode. 409 while that round is still open. |

A removed document is invisible below Manage everywhere (404, as if it never existed).

### 5.1a Email verification (§A3.3) — only for INVITED addresses

When the server has email set up, an invitee can prove their address; a host can
require it (`POST /huddles/:id/verification {required}`, host only, refused without mail).
All three are `POST /huddles/join` with the usual `code`/`password`/`identity`:

1. Plain join → `401 verification-required` when the Huddle requires it.
2. `+ sendVerificationCode: true` → `202 { codeSent: true }` (the code is MAILED, never
   returned); `429 { reason: "try-later", retryAt }` (one a minute, five an hour);
   `503 verification-unavailable` without mail; `401 not-invited` for a walk-in — ⚠ an
   open-mode walk-in is never mailed, not even a code (owner, 2026-09-23).
3. `+ verificationCode: "123456"` → `200` with `verified: true` and a **`deviceToken`**,
   ONCE. Keep it (per Huddle, per address) and send it as `verification` on every later
   join. A code works once; a token dies when the address is taken off the list.

### 5.1b Mail the host's Redline asks for

Every mail comes back in the reply as `{ to, sent: true }` or `{ to, sent: false, reason,
text?, subject? }` — when not sent (mail off, not permitted, no `AMED_PUBLIC_URL`),
**show `text` for copying**. ⚠ The join code is needed IN THE CLEAR for invite and reopen
mail (the server keeps only its hash); it is checked, never stored.
- Invite: `POST …/invites { email, role, code }`.
- Finished: `POST …/links { recipients, send: true }` — each invitee gets only THEIR links.
- Reopened: `POST …/reopen { send: true, code }` — every invitee.
- The purge warning goes to the host by itself, once per date, three days out — if the
  host's identity is an email address.

### 5.2 Rooms

- `project:<huddleId>` — the **control room**. Carries no markups (every write is
  refused). On join, and whenever anything changes, the server sends **your own**
  `huddleState` frame: title, state, round, YOUR role, mode, documents (removed ones only
  for Manage and the host), attendees (one per person, with `verified`), `purgeAt`.
- `doc:<huddleId>/<docId>` — one per document; ordinary markup `op`s. **Markups only:**
  `sheetOp`, `commentOp` and Draft frames are refused in a Huddle room.
- `roomState { readOnly, reason? }` arrives in a document room when it becomes read-only
  (`locked`, `removed`, `finishing`, `finished`) or writable again — and on JOIN if it is
  already read-only. Grey the tools out on it; the server refuses the ops regardless.

### 5.3 ⚠ A role is what it is NOW, not what the ticket says

The server re-resolves a person's role from the invite list on every write, every HTTP
call and every admission; only the host's role (proved by the host key) is final.
- A **demotion** or **removal** holds from the person's next op, on connections they
  already have (`unauthorized` "your role in this Huddle is View", non-fatal; a removal
  is a fatal disconnect). Nothing for the client to do but show it.
- A **promotion** (View → Markup) arrives in `huddleState.role`, but a connection's
  write permission is fixed at its handshake — ⚠ **rejoin the document rooms** (fresh
  ticket from `/huddles/join`) when your role rises, or your ops keep answering
  "your role is read-only".

### 5.4 Errors a Huddle client must handle

`document_locked` and `huddle_finished` are **non-fatal** refusals of one op batch — keep
the connection. `huddle_purged` is **fatal**: the Huddle was deleted; show that, and do
not reconnect.

## 6. The Plan Room (self-hosted, 0.7.4) — `docs/PLANROOM.md`

A Plan Room is the lasting shared store: folders, files, a version history per file,
check-out / check-in, share links, retention. The shapes live in
`packages/protocol/src/planroom.ts` (`PLANROOM_SCHEMA_VERSION`); Redline mirrors them
(coupling 12 — **the servers repo owns the shape; change it here first**). Requests are
strict (an unknown field is a 400); replies may gain fields — read them with passthrough.

⚠ **A Plan Room ticket is not a Huddle ticket.** Join over HTTP; pass the ticket as
`Authorization: Bearer <ticket>` on every route below and as `hello.token` in the Plan
Room's rooms. It lives 10 minutes; join again for a new one. ⚠ `verified` is always
`false`: on self-hosted every name in a Plan Room is a claim (§63.9's wording).

### 6.1 HTTP

| Route | Who | What |
|---|---|---|
| `POST /planrooms` | admin token, or a body `hostCode` (shared, or a personal one from `/admin/huddle-hosts` — the SAME list as Huddle's) | `{ title, identity, mode?, openRole?, password?, lockMode?: drawing\|document, retentionDays?: null\|1–3650, staleDays? }` → `{ planroomId, code, hostKey }` — ⚠ `code` and `hostKey` shown ONCE. |
| `POST /planrooms/join` | anyone (rate-limited per address) | `{ code, identity, password?, hostKey? }` → `{ planroomId, ticket, role, verified: false, title, state, lockMode, storedAt }`. Refusals: `bad-code` 401 (also "no such code"), `password-required`/`password-wrong` 401, `not-invited` 401, `deleted` 410. |
| `GET /planrooms/:id` | view | The whole tree: `{ title, role, mode, lockMode, retentionDays, staleDays, storedAt, folders: [path…], files: [{ fileId, folder, name, position, currentVersion, pdfHash, bytes, checkout }] }`. `checkout` is `{ holder, since, mode, note?, stale }` or null. |
| `POST /planrooms/:id/folders` · `/folders/move` · `/folders/delete` | manage | `{ path }` · `{ from, to }` (rename IS move; the subtree moves with it) · `{ path }` (only an EMPTY folder). Paths are `/` or `/A/B` — no `.`, `..`, `\`, empty or padded segments. |
| `PUT /planrooms/:id/files?folder=&name=&sha256=&note=` | manage | Raw PDF body (`%PDF-`, cap `AMED_MAX_PDF_MB`). ⚠ `sha256` of the bytes is REQUIRED; a mismatch is **422 and nothing is stored**. → `{ fileId, version: 1, pdfHash }`. The server mints `fileId`; a name is unique in its folder, case-insensitively (409). |
| `GET /planrooms/:id/files/:fileId/pdf?version=n` | view | The PDF (default: current). `ETag` = sha256 (send `If-None-Match` → 304); `X-Planroom-Version` says which version it was. A version retention removed answers **410 `removed-by-retention`** with the date. |
| `GET /planrooms/:id/files/:fileId/versions` | view | Newest first: `{ version, author, at, note?, bytes, pdfHash, current, removedAt? }`, plus `markupSets` and `reviews`. |
| `POST /planrooms/:id/files/:fileId/checkout` | markup | `{ mode?: drawing\|document, note? }` — default is the Plan Room's `lockMode`; a stricter mode is allowed, a looser one is **409**. Taken → **409 `{ reason: "Checked out by sam@x since 2026-09-20 (drawing lock)", checkout }`** — show that sentence as it is. |
| `PUT /planrooms/:id/files/:fileId/checkin?sha256=&note=` | the holder | New PDF bytes → the next version, and the lock released, atomically. Identical bytes → `{ version: null, unchanged: true }` (released, no version). Not the holder → 409 naming the holder; not checked out (e.g. the host broke it) → 409. |
| `POST /planrooms/:id/files/:fileId/undo-checkout` | the holder | Released; nothing published. |
| `POST /planrooms/:id/files/:fileId/break-checkout` | host | `{}` → **409 `{ reason: "confirm", checkout, warning }`** — show the warning. Then `{ confirm: true, holder: "<the holder you were shown>" }` → 200. ⚠ If the lock changed hands meanwhile the confirm is 409 and nothing is broken. Staleness (`checkout.stale`, after `staleDays`) is a report — a lock is never released by time. |
| `POST /planrooms/:id/files/:fileId/update` · `/delete` | manage | `{ name?, folder?, position? }` — the id (and the markups) never change · delete everything of the file (refused while checked out, naming the holder). |
| `GET/POST /planrooms/:id/invites` · `/invites/remove` · `/mode` | manage | As Huddle's. ⚠ Granting Manage, or changing/removing someone who has it, is the host's alone. Removal drops the person from every room at once; the reply names them. **Nothing is mailed** — show the code for copying. |
| `POST /planrooms/:id/shares` | manage | `{ fileId, version?, expiresAt?, password?, noDownload? }` → `{ id, path: "/s/<token>", url?, version, … }`. ⚠ The token is in `path` and shown ONCE. `version` defaults to the current one AT MINT — the link keeps serving those bytes after later check-ins. ⚠ **No-download is a request, not a lock**; say so in the dialog. |
| `GET /planrooms/:id/shares` · `POST /planrooms/:id/shares/revoke {id}` | manage | List (file, version, expiry, no-download, has-password, access COUNT — never who, never a token) · revoke one. |
| `GET /s/<token>` · `POST /s/<token>` (form `password`) | **no account** — the link is the credential | The PDF (`inline` if no-download, else attachment). A revoked, expired, unknown link, or one whose file or version is gone, answers the same "no longer available" page. No CORS: open it in a browser, do not fetch it. |
| `POST /planrooms/:id/huddles` | manage **and** a host code | `{ title, files: [{ fileId, version? }], hostCode, mode?, openRole?, password?, retentionDays? }` → the Huddle's create reply (`huddleId`, `code`, `hostKey` — shown ONCE) plus `documents: [{ docId: "<fileId>-v<n>", fileId, version, name: "A-201 (v3).pdf" }]`. No re-upload: each document IS the version's bytes. ⚠ Plan Room Manage alone is not enough — creating a Huddle is the server's call (`403 not-a-host` without the code). |
| `GET /planrooms/:id/markup-sets/:setId` · `POST …/:setId/delete` | view · manage | A finished round's frozen snapshot of that document (a `RoomSnapshot`, verbatim JSON) — render it over the version it names. ⚠ Attached AUTOMATICALLY when the Huddle's round reaches FINISHED, as `"Huddle: <title>, Round n — k markups"` on the version reviewed, and **never as a new version**. It outlives the Huddle's purge. |
| `POST /planrooms/:id/markup-sets/attach` | manage | Attach again (idempotent) — for a round whose automatic attach failed. |
| `POST /planrooms/:id/settings` | host | `{ title?, lockMode?, retentionDays?, staleDays?, password?: string\|null }`. |
| `GET /planrooms/:id/events` | manage | The audit. |
| `POST /planrooms/:id/delete` | host | Deletes everything; the code then answers `410 deleted`. |

### 6.1a Admin routes (the admin token) — what `/admin` (the admin console) drives

Every one is `Authorization: Bearer <AMED_ADMIN_TOKEN>`; `401` without it. All are GET or
POST, so the `/admin` preflight's `GET, POST, PUT` covers them (`adminConsole.e2e.test.ts`
reads the page's calls and checks each against the server).

| Route | What |
|---|---|
| `GET /admin/huddle-hosts` | `{ hosts: [{ identity, addedAt, addedBy }], sharedHostCode: boolean }` — whether `AMED_HOST_CODE` is set, never the code. |
| `POST /admin/huddle-hosts` · `…/remove` | `{ identity }` → `201 { identity, code }` — the personal host code, ONCE; re-issuing REPLACES the old code · remove it. One list for Huddles and Plan Rooms. |
| `GET /admin/huddles` | `{ huddles: [{ huddleId, title, host, state, round, mode, retentionDays, createdAt, purgeAt? }] }` — on a `purged` tombstone `purgeAt` is when it was deleted. |
| `POST /admin/huddles/:id/rekey` | `{ huddleId, hostKey }` — ONCE. The old key stops making anyone the host. `404` unknown, `410 purged`. |
| `POST /admin/huddles/:id/delete` | The host's delete without the host key — the same purge (tombstone, `huddle_purged` to live connections). `{ huddleId, purged: true }`; `404`, `410 purged`. |
| `GET /admin/planrooms` | `{ planrooms: [{ planroomId, title, host, state, mode, lockMode, createdAt, deletedAt? }], storedAt }` |
| `POST /admin/planrooms/:id/rekey` · `…/delete` | As Huddle's: `{ planroomId, hostKey }` ONCE · the host's delete (`{ planroomId, deleted: true, released }`); `404`, `410 deleted`. |
| `GET /admin/mail` · `POST /admin/mail/test` | `{ enabled, status }` (the redacted status line) · `{ to }` → `200 { ok, to, subject }` when the RELAY accepted it (not delivery); `400` not one address, `502` relay failed, `503` mail off — each with `{ reason, error }`. |

### 6.2 Rooms

- A file's markups live in `doc:<planroomId>/<fileId>` — markups ONLY (sheet, comment and
  Draft frames are refused). `project:<planroomId>` carries presence and nothing else.
- ⚠ A Plan Room room is opened by a Plan Room ticket and nothing else — not the server join
  code, not another Plan Room's ticket, not a Huddle's.
- A room for a file that does not exist is refused.
- ⚠⚠ **Whole-document lock** (`checkout.mode: "document"`): every op from anyone but the
  holder — the host included — is refused with the non-fatal **`document_locked`**, whose
  `message` names the holder. Connected non-holders get `roomState { readOnly: true,
  reason: "locked" }` when the lock is taken (and on joining under it), and
  `{ readOnly: false }` when it goes. Disable the tools; do not let them fail on use.
- **Drawing lock**: markups stay open to everyone with Markup; only the PDF is locked.
- ⚠ Under a whole-document lock the HOLDER's markups reach the Plan Room only through the
  room: flush them to the room **before** checking in — the check-in carries PDF bytes only.
