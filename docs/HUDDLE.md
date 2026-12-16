# Huddles and the Plan Room — server requirements

> **Status: DESIGN. Nothing in this file is built.** Written 2026-09-22 from the
> owner's decisions of that day, on branch `next/huddle`, against `origin/main`
> `789d2b1`. Every "exists" claim below was measured at that commit and carries a
> `file:line`; re-measure before building from one, because pins slide.
>
> **Companions:** `amalgative_redline` `spec.md` §63 (Huddle behaviour) and §64
> (Plan Room behaviour), and `docs/COLLAB_PLAN.md` there (phases, probes, risks).
> **Builds on:** `docs/VERSIONING.md` (project revisions, check-out/check-in —
> decisions settled 2026-07-27). The Plan Room (§B) is that design with folders and
> file versions added; it does **not** replace it.
>
> **Ships:** Huddle in Redline **0.7.3**, Plan Room in **0.7.4**. ⚠ **Servers
> first**, both times: see §A10.

---

## 0. Names — user-facing and internal

| User sees | Internal / protocol | Why |
|---|---|---|
| **Huddle** | `huddle` (entity), ids `h-<base32>` | Owner, 2026-09-22. A Huddle is **not** a room: it OWNS several rooms (§A2). "room" stays the sync-unit term exactly as today. |
| **Plan Room** | `planroom` (entity), ids `pr-<base32>`, HTTP `/planrooms/…` | Owner, 2026-09-22. ⚠ **Never shorten it to "room" in code, logs or docs** — a Plan Room is not a sync room, and the family's grep for `room` must keep meaning the sync unit. `vault` was considered and rejected: Redline already uses it (`src/state/xfdfVaultStore.ts`). `project` is Sequence's core noun and already a room SCOPE here. |
| View / Markup / Manage | wire roles `viewer` / `editor` / `editor` + huddle capability — §A4 | The wire's four roles are unchanged. |
| Host | wire role `owner` | |

Rejected names, so they are not re-proposed: Room, Session, Studio (Bluebeam
trademark), Space / Project / Workspace (taken in the family), Set (Redline's Sets,
`src/engine/sets/`).

---

# Part A — Huddle (0.7.3)

## A1. What exists, what is partial, what is missing — measured

| Decision | Exists | Partial | Missing |
|---|---|---|---|
| **Join by code** | Per-room codes `apps/self-hosted/src/server.ts:71-77` (8 hex chars), checked in the authorizer `:84-87`; server-wide `AMED_JOIN_CODE` `config.ts:52` | ⚠ **Per-room codes live in a `Map` in memory** (`server.ts:72`) — a restart forgets every one and the room falls back to the server-wide code | Persisted codes; a **password**; rate-limiting of code guesses on the WebSocket path (the link limiter exists only for `/p/`, `server.ts:156`) |
| **Invite by email with a role** | Members table `packages/storage/src/sqlite.ts:64-68` (`id, role, added_at`), `POST /admin/members` `server.ts:294-303`, `AMED_ALLOWLIST_ONLY` `config.ts:58` enforced at `server.ts:92-94` | Membership is **server-wide**, not per Huddle or per room; managed only with the **admin bearer token** (`isAdmin`), so a Huddle host who is not the server's admin cannot invite anyone | Per-Huddle invites; any email sending (`grep -ri smtp` over `apps packages infra` finds nothing) |
| **Code-only ("open") mode** | This is today's default: unknown identities join as `editor` (`server.ts:120`) | — | A per-Huddle mode switch (today it is the server-wide `allowlistOnly`) |
| **Roles** | Wire roles `owner/editor/commenter/viewer` `packages/protocol/src/messages.ts:70`; `canWrite` `:74`; enforced once per connection `packages/ws-host/src/host.ts:147,239,348`. Six-role permission model + resolver `packages/protocol/src/permissionModel.ts:69,211,248` | `canWriteOps` is fixed **at the handshake** (`host.ts:239`) — a role change or a finish does not reach a connected client | A per-Huddle role store; "Manage" (a management right that is not a wire role) |
| **Identity proof** | Cloud: HMAC connect ticket `packages/licensing/src/ticket.ts`, minted only server-to-server `apps/cloud-control-plane/src/server.ts:197-218` | Self-hosted: `hello.identity` is **client-declared** (`server.ts:106-119` says so at length) | Any self-hosted proof. Cloud: **nothing mints a ticket for a person** — the ⛔ accounts decision in `FAMILY_LOG.md` (2026-09-10) is still open |
| **Several PDFs per Huddle** | Room ids `doc:<projectId>/<docId>` and `project:<projectId>` parsed at `messages.ts:604-618`; a snapshot is already keyed by `docId` (`RoomSnapshotSchema` `messages.ts:337`); `putBlob`/`getBlob` `packages/storage/src/store.ts:45-47`, SQLite `blobs` table `sqlite.ts:60-63`, S3 on cloud `cloud.ts:119-124` | The `project:` scope is **parsed and never served** — nothing implements "membership + doc registry + presence" (`messages.ts:1-8`'s header) | **Every caller of `putBlob`/`getBlob`.** `grep` finds only the three implementations: no route, no frame, nothing uploads or serves a PDF. ⚠ And the WebSocket cap is **512 KB** (`host.ts:89`), so PDFs cannot travel as frames |
| **Document status** | — | — | Entirely |
| **Finish → read-only archive** | Room persistence + eviction `packages/sync-core/src/roomManager.ts:49,56`; `/admin/kick` `server.ts:314` | Read-only exists **per role**, never per room | A room-level closed state; a round/archive record; a frozen-clock snapshot per document |
| **Downloads (flattened / annotations)** | Published links with password, expiry, noDownload, access counts `packages/protocol/src/publishedLink.ts`, routes `server.ts:389-438`; stored client-rendered artifacts `publishedLink.ts:224-251` | Capability enum is `viewSheet / submitForm / updateRequest` only (`publishedLink.ts:56`); artifacts capped at **32 MB** (`:229`) — below a real drawing set; the password is stored as **unsalted SHA-256** (`hashSecret`, `:95`) | A download capability; a size cap fit for drawing sets; a PDF engine (the server has none: runtime deps are `zod` and `ws`) |
| **Markup summary report** | — (server) | — | Entirely server-side. ✅ Redline already builds one: `src/engine/export/summaryReport.ts`, `markupsExport.ts` (CSV/Markdown/XML) |
| **Retention (delete after N days)** | — | `VERSIONING.md` §8 specifies a mark-and-sweep for unreachable objects (unbuilt) | Any delete: `RoomStore` has no `deleteRoom`/`deleteBlob` (`store.ts:36-49`); no scheduler |
| **Email on close** | — | — | Entirely: no SMTP, no provider, no public-URL setting |
| **Carry-back** | Final state = the room snapshot at a clock (`sync-core/room.ts`) | — | An endpoint that serves one document's frozen final snapshot |
| **Reopen (Round 2)** | — | — | Entirely |
| **Redline shows it to testers** | Client built: `src/ipc/collab*.ts`, `src/ui/panels/CollabPanel.tsx` | Panel is `deferred: "1.1"` (`src/ui/panels/activityPanels.ts:127-134`) — hidden on beta | Everything Huddle-shaped; see Redline `spec.md` §63 |

⚠ **Pre-existing defect found while measuring, not caused here:**
`packages/protocol/test/entrypointGuard.test.ts:98` **fails on macOS on `main`**
(measured in the main checkout, 4 pass / 1 fail): the fixture's temp path is under
`/var/folders/…`, which macOS resolves through `/private/var`, so
`fileURLToPath(import.meta.url) === process.argv[1]` is false for
`apps/cloud-control-plane/src/server.ts` even when it IS the entrypoint. Either the
guard needs `realpathSync` on both sides or the test's fixture path does. Filed in
`FAMILY_LOG.md`.

---

## A2. Data model

```
Huddle ─┬─ HuddleDocument ×N ── one markup room each:  doc:<huddleId>/<docId>
        ├─ HuddleInvite ×N
        ├─ HuddleRound ×N (1 = first; each finish closes one; each reopen opens the next)
        └─ one control room:                         project:<huddleId>
```

**Why the control room is `project:<huddleId>`.** The wire already reserves that
scope for *"a workspace: membership + doc registry + presence"* (`messages.ts:1-8`)
and `parseRoomId` already parses it; nothing serves it. A Huddle's roster, its
document list, its state and per-document statuses are exactly that. Using it adds
**no new room-id grammar**, and the document rooms keep the shape every existing
client already mints under — Redline's wire `docId` comes from the ROOM
(`parseRoomId(room).docId`, fixed at `amalgative_redline@32375a7`), so a document
room needs no client change to sync markups.

⚠ **Namespace collision, stated rather than hoped away:** the `projectId` slot is
shared with Sequence's project ids on the same server. Huddle ids are prefixed
`h-` and Plan Room ids `pr-`; a Sequence project id that starts with either prefix
must be refused at creation there. (Or add a `huddle:` scope — rejected, see §A12
Q-W1.)

**One room per document, not one room holding every document.** A room could hold
several `docId`s today (the snapshot is keyed by them), but then every attendee
receives every document's ops, a 30-sheet Huddle's welcome carries 30 documents'
markups, and a per-document status (§A6) could not be enforced by the room's own
write gate. Per-document rooms also mean a per-document read-only flag is one
check at `host.ts:348`.

### A2.1 Tables (self-hosted, SQLite; cloud maps to Postgres + S3 as `VERSIONING.md` §3 does)

```sql
CREATE TABLE IF NOT EXISTS huddles (
  id              TEXT PRIMARY KEY,          -- 'h-' + 16 base32 chars
  title           TEXT NOT NULL,
  host            TEXT NOT NULL,             -- identity string of the creator
  host_key_hash   TEXT NOT NULL,             -- scrypt; the host's secret (§A3.4)
  mode            TEXT NOT NULL,             -- 'invite' | 'open'
  code_hash       TEXT NOT NULL,             -- scrypt of the join code
  code_lookup     TEXT NOT NULL UNIQUE,      -- HMAC(serverSecret, code) — find the Huddle without a scan
  password_hash   TEXT,                      -- scrypt, NULL = no password
  state           TEXT NOT NULL,             -- §A5
  round           INTEGER NOT NULL,          -- current or last round, 1-based
  retention_days  INTEGER,                   -- NULL = keep until the host deletes
  purge_at        INTEGER,                   -- epoch ms, set at finish, cleared at reopen
  source_planroom TEXT,                      -- 'pr-…' when started from a Plan Room (Part B)
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS huddle_documents (
  huddle_id  TEXT NOT NULL,
  doc_id     TEXT NOT NULL,                  -- stable within the Huddle; the room's docId
  name       TEXT NOT NULL,                  -- display file name
  pdf_hash   TEXT NOT NULL,                  -- sha256 of the source bytes; blob key 'pdf/<hash>'
  bytes      INTEGER NOT NULL,
  pages      INTEGER,
  status     TEXT NOT NULL,                  -- §A6
  position   INTEGER NOT NULL,
  added_by   TEXT NOT NULL,
  added_at   INTEGER NOT NULL,
  source_ref TEXT,                           -- 'pr-…/<path>@<version>' when from a Plan Room
  PRIMARY KEY (huddle_id, doc_id)
);
CREATE TABLE IF NOT EXISTS huddle_invites (
  huddle_id   TEXT NOT NULL,
  email       TEXT NOT NULL,                 -- lower-cased, trimmed; the identity key
  role        TEXT NOT NULL,                 -- 'view' | 'markup' | 'manage'
  invited_at  INTEGER NOT NULL,
  verified_at INTEGER,                       -- §A3.3; NULL = never proved
  PRIMARY KEY (huddle_id, email)
);
CREATE TABLE IF NOT EXISTS huddle_rounds (
  huddle_id   TEXT NOT NULL,
  round       INTEGER NOT NULL,
  opened_at   INTEGER NOT NULL,
  finished_at INTEGER,
  finished_by TEXT,
  clocks      TEXT,                          -- JSON { docId: roomClock } frozen at finish
  artifacts   TEXT,                          -- JSON manifest, §A7
  PRIMARY KEY (huddle_id, round)
);
CREATE TABLE IF NOT EXISTS huddle_events (   -- audit: who did what, append-only
  huddle_id TEXT NOT NULL, at INTEGER NOT NULL, who TEXT NOT NULL,
  what TEXT NOT NULL, detail TEXT
);
```

⚠ **PDF blobs are content-addressed (`pdf/<sha256>`)**, the key `VERSIONING.md`
§4.2 already asks for. Two Huddles over the same drawing — or a Huddle started from
a Plan Room — store it once, and the purge (§A8) must therefore **reference-count**
before deleting a blob.

⚠ **Why not store invites in `workspace_permissions`.** The permission model's
types and resolver are reused (§A4), but its STORAGE is authored by Sequence and
replaced whole by `PUT /admin/permissions` (`server.ts:344-388`). Writing Huddle
assignments into it would make this server a second author of a model coupling (5)
says Sequence authors — and Sequence's next PUT would silently delete every invite.

---

## A3. Access — invite and open mode, and what an identity is worth

### A3.1 The two modes (owner, 2026-09-22)

| | **Invite** | **Open (code only)** |
|---|---|---|
| Who may join | A person whose email is on the Huddle's list **and** who has the code (+ password if set) | Anyone with the code (+ password if set) |
| Role on joining | The role on their invite | The Huddle's **open-mode default role**, chosen by the host (recommend default **Markup**) |
| Emails sent | Invite, finish notice | Finish notice **only to verified addresses** (§A9.3) |

A host can switch modes while the Huddle is open. Switching Invite → Open admits
people not on the list; switching Open → Invite **disconnects** connected attendees
not on it (server kicks them from every room of the Huddle) and says so to the host
before confirming.

### A3.2 The join handshake — an HTTP pre-join that mints a ticket

A password cannot ride in `hello` without changing `HelloSchema` (`messages.ts:82`),
and the code alone must not be the thing each document room checks, because then a
password would be checked once and bypassed on every other room. So:

```
POST /huddles/join   { code, password?, identity, verification? }
  → 200 { huddleId, ticket, role, title, state, documents[] }
  → 401 { reason: "bad-code" | "password-required" | "password-wrong" | "not-invited" }
  → 410 { reason: "purged" }
```

- `ticket` is an HMAC ticket from `packages/licensing/src/ticket.ts` (`issueTicket`,
  already used by cloud), claims `{ huddleId, identity, role, verified, exp }`,
  **TTL 10 minutes**, re-mintable by calling join again. It goes in `hello.token`
  for the control room and every document room of that Huddle. The self-hosted
  authorizer gains a ticket path beside its code path.
- ⚠ **So `HelloSchema` does not change** — and self-hosted and cloud now put the
  same KIND of thing in `token` (a signed ticket), which is what makes one client
  code path honest for both.
- ⚠ The refusal reasons are distinct for the host's sake but the **order** follows
  `publishedLink.ts`'s rule (validity before password), so a wrong code is never a
  password oracle. Rate-limited per source address with the existing
  `LinkRateLimiter` shape.
- ⚠ **A wrong `bad-code` and a Huddle that never existed answer identically.**

### A3.3 ⚠⚠ What an identity is worth — the part the UI must say out loud

**Self-hosted, no email configured:** `identity` is **a string the joiner types**.
An invite list is a list of NAMES, not proof. Anyone holding the code (and password)
who types an invited address **receives that person's role**, Manage included.
Nothing on the server can tell. This is today's documented property
(`server.ts:106-119`) and a Huddle does not make it better; it must not make it
look better.

**Self-hosted, email configured (§A9):** the server can prove **control of a
mailbox**. On first join as an invited address it emails a **6-digit one-time code**
(10-minute expiry, 5 attempts); the joiner types it into Redline; the server sets
`verified_at` and returns a long-lived **device token** (random 256-bit, stored
hashed server-side, stored in Redline's settings, revocable by the host) that
satisfies `verification` on later joins. ⚠ A code, not a clickable magic link:
Redline is a desktop app, and a link that opens a browser cannot hand the proof back
to the app without a registered URL scheme — which Redline does not have (see
`amalgative_redline` `docs/COLLAB_PLAN.md` risk R6). A host may **require
verification** per Huddle; with it off, an unverified joiner gets their role but is
shown to everyone as *unverified*.

**Cloud:** real proof is a sign-in whose result the control plane signs into the
connect ticket (`apps/cloud-control-plane/src/server.ts:197-218` is already shaped
for it: identity rides in the signed claims). ⛔ **Nothing mints that ticket for a
person** — the product has no accounts (`FAMILY_LOG.md` 2026-09-10, still ⛔
pending). **Cloud Huddles are therefore not in 0.7.3.** §A12 Q-A1.

### A3.4 Who may create a Huddle, and who is its host

- **Creation (self-hosted):** requires the server's **host code** — a new setting
  `AMED_HOST_CODE`, distinct from the join code. Without it set, only the admin
  token may create. ⚠ Recommended over "anyone with the join code may host":
  creating a Huddle stores PDFs on somebody's disk and can make the server send mail.
  §A12 Q-A2.
- **Host authority** is a **host key**: 256 random bits returned once by
  `POST /huddles`, stored hashed (`host_key_hash`) and kept in the creator's Redline
  settings. Every host action needs it. ⚠ This is the honest model for self-hosted:
  the host is *whoever holds the key*, exactly as a joiner is whoever holds the code.
  A lost key is recoverable only by the server admin (`POST /admin/huddles/:id/rekey`).
  The admin may also delete a Huddle outright (`POST /admin/huddles/:id/delete`, the host's
  purge without the key) — for one whose host is gone and whose retention is "keep until I
  delete it". Both are on the admin console (`/admin`) since 2026-09-23.
- **Manage-role attendees** act with their ticket (role `manage`), and can do
  everything the host can **except** finish, reopen, delete, change retention, and
  grant or revoke Manage.

---

## A4. Roles — reusing the permission model's resolution, not its storage

| Redline says | Can | Invite value | Resolved as `ManageRole` | Wire role (`serverRole`, `permissionModel.ts:211`) |
|---|---|---|---|---|
| **View** | open documents, see everyone's markups and presence, download what the host allows | `view` | `viewer` | `viewer` |
| **Markup** | View + add/edit/delete their own and others' markups (LWW, as today) | `markup` | `editor` | `editor` |
| **Manage** | Markup + add/remove/reorder documents, set document status, invite, change roles below Manage | `manage` | `admin` | `editor` |
| **Host** | everything, incl. finish/reopen/retention/delete | (creator) | `owner` | `owner` |

- ⚠ **`admin` → `editor` is exactly the down-mapping `serverRole` already
  documents**: *"a sync room has no admin… 'cannot invite' is enforced by whatever
  issues invitations"*. The Huddle API is that issuer. So Manage costs **no change to
  the permission model** (coupling 5) and no change to the wire's four roles.
- Resolution builds a transient `WorkspacePermissions` from `huddle_invites`
  (assignments at scope `project`, objectId = huddleId, principal = email) and calls
  the existing `effectiveRole` (`permissionModel.ts:248`), so its two tie-break rules
  apply unchanged if one person is invited twice.
- ⚠ **Commenter is not offered.** Redline has no comment-only surface today (replies
  are read-only in 1.0, `docs/COLLAB_CLIENT.md`), and a role whose only difference
  is a button that does not exist is a role nobody can test. §A12 Q-A3.
- ⚠ **Roles are enforced per connection at the handshake** (`host.ts:239`). A role
  change or a finish must reach live connections: the server re-evaluates and either
  pushes a `huddleState` frame and flips the connection's write flag in place, or
  closes the connection with a NON-fatal code so the client rejoins with a new
  ticket. Recommended: flip in place (needs a `setRole` on the ws-host connection) —
  a forced reconnect loses in-flight ops for no reason.

---

## A5. State machine — open, finishing, finished, reopened, purged

```
             create                finish (host)             retention elapses
   (none) ──────────▶ OPEN ──────────────▶ FINISHING ──▶ FINISHED ──────────────▶ PURGED
                        ▲                     │  │            │                       (terminal)
                        │   host cancels /    │  │ artifacts  │ reopen (host):
                        │   upload fails ─────┘  │ complete   │ round += 1, purge_at := NULL
                        └────────────────────────┴────────────┘
                     host deletes (any state) ──────────────────────────────▶ PURGED
```

| State | Rooms | HTTP | Joins |
|---|---|---|---|
| **OPEN** | writable per role and per document status | full | yes |
| **FINISHING** | ⚠ **read-only immediately** — every op refused with non-fatal `huddle_finished` | host uploads artifacts (§A7) | yes (read-only) |
| **FINISHED** | read-only; rooms may be evicted; snapshots at the frozen clocks are the archive | downloads, report, final snapshots | yes, read-only, until purge |
| **PURGED** | deleted | `410` | `410 purged` |

- **Finish is two-phase on purpose.** Freezing is instant and server-side (record
  each document room's `clock` in `huddle_rounds.clocks`, set rooms read-only,
  broadcast). Rendering is slow and client-side (§A7). If the host's Redline dies
  mid-render, the Huddle stays FINISHING, **already frozen**, and the host resumes
  from the same point; nobody's markups can move under a half-rendered archive.
  A host may also **cancel** a FINISHING Huddle back to OPEN.
- **The archive of a round is its frozen clocks**, not a copy: the room's LWW state
  at `clock` is reconstructible because the snapshot is kept at finish. On reopen,
  the round's snapshot is copied to `huddle/<id>/round-<n>/<docId>.snapshot.json`
  before the room becomes writable again, so Round 1 stays downloadable while
  Round 2 edits the same rooms. ⚠ Without that copy, reopening would silently rewrite
  Round 1's archive.
- **Reopen** (host): `round += 1`, `purge_at := NULL`, rooms writable, invites kept,
  documents kept (host may add new versions). Reopen is refused after PURGED.
- **Read-only must reach LIVE connections** — the same requirement as §A4's role
  change. A new per-room flag `closed` checked at `host.ts:348` beside `canWriteOps`.
- Every transition appends to `huddle_events` (who, when) — the host's audit.

### A5.1 As built (step 6, 2026-09-23) — where it differs from the text above

- ⚠ **A round's archive is written AT FINISH, not copied at reopen.** The text above copies
  the snapshot to `huddle/<id>/round-<n>/<docId>.snapshot.json` "before the room becomes
  writable again". Finish writes it instead, once, from the LIVE room when it is loaded
  (the stored snapshot can be behind it). The rooms are frozen from then until reopen, so
  the bytes are the same either way — and writing it at finish means reopen has nothing
  to get wrong. `GET …/final?round=n` serves that file verbatim.
- ⚠⚠ **"An op in flight across finish" is closed with a SYNCHRONOUS gate.** `writeGate`
  is async (it reads the store), so an op could pass it and apply a few microtasks later
  — after the archive was taken. ws-host now also asks `writeGateNow` immediately before
  `applyOps`, with nothing awaited between; finish sets its freeze flag before its first
  `await`. An op is either in the archive or refused. Proven deterministically in
  `huddleFinishRace.test.ts`; `writeGateCoverage.test.ts` holds host.ts to the ordering.
- **`purge_at` is set at COMPLETE** (FINISHING → FINISHED), not when finishing starts — the
  retention clock should not run while the host's render is still in progress, and the
  finished-mail's stop date (§A9.2) is computed at the same moment.
- **Step 7's artifact upload and manifest check landed with step 6** — the gate "a manifest
  naming a hash the server never received keeps the Huddle FINISHING" is tested there.
  Published download links (the rest of step 7) are still owed.
- **The host's delete is `purgeHuddle`**, the same tombstone as retention, and drops live
  rooms with `huddle_purged`.
- ⚠ **A role change reaches live connections by RE-RESOLVING, not by flipping a flag.**
  §A4 recommended a `setRole` on the ws-host connection. Instead the role is re-read from
  the invite list wherever it matters — `writeGate` (which now receives the connection's
  auth context), every HTTP call, every admission, every `huddleState` — and only the
  host's role is taken from the ticket. A demotion or removal therefore holds from the
  next op with no ws-host surgery; a removal also kicks. The cost: a PROMOTION does not
  lift a connection's handshake-time read-only flag, so Redline rejoins its document
  rooms when `huddleState.role` rises (`CLIENT_INTEGRATION.md` §5.3).
- **Mail as built (§A9):** ⚠ invite and reopened mails carry the server and code as
  TEXT, never a `/h/<code>` link — nothing serves one, Redline has no URL scheme, and a
  code in a URL is in every log on the way. The finished mail is sent by minting links
  with `send: true`, so each recipient gets only their own. The purge warning is keyed
  per `purge_at` (moved date → warned again; same date → never twice) and goes only to a
  host whose identity is an address. `requireVerification` is HOST-only and governs roles
  from the invite list; codes go only to invitees.
- ⚠ **Download links carry NO `expiresAt`** — §A9.2 says "expiring at `purge_at`". A link
  lives exactly as long as its Huddle instead: reopen CLEARS `purge_at`, so an expiry
  copied onto the link at mint would strand links a finished round already handed out,
  while the Huddle they point into lives on. The purge deletes the link ROWS (they name
  recipients) along with the files, and `/d/` also refuses anything whose Huddle is a
  tombstone. The finished-mail's "links stop working on <date>" stays true: that is the
  purge date. Served at `/d/<token>`, NOT `/p/`, capability `downloadArtifact`
  (`PUBLISHED_LINK_SCHEMA_VERSION` 1.1.0) — each route refuses the other's tokens.

---

## A6. Documents — the document manager

- **Add** (host/Manage): `PUT /huddles/:id/documents/:docId` with the PDF as the
  **HTTP body** (streamed, never a WebSocket frame — the WS cap is 512 KB). The server
  hashes while receiving, stores `pdf/<sha256>` if absent, records the row. Cap
  `AMED_MAX_PDF_MB`, default **250**. ⚠ Quota: cloud counts blob bytes against the
  plan (`VERSIONING.md` §8: *"The PDF blobs dominate"*).
- **Fetch**: `GET /huddles/:id/documents/:docId/pdf` with the ticket as bearer;
  `ETag` = the hash so Redline skips a download it already has (it can compare its
  local file's hash first).
- **Replace** (new version of the same sheet) is **not** in 0.7.3: add the new PDF as
  a new document and set the old one to `removed`. Markups do not migrate between
  PDFs automatically (that is slip-sheeting, a Plan Room/0.7.4+ concern).
- **Status per document** (host/Manage), recommended set (§A12 Q-A4):

  | Status | Listed | Markup | Meaning shown to attendees |
  |---|---|---|---|
  | `open` | yes | per role | *Open for markup* |
  | `locked` | yes | **no** (room read-only) | *Locked — review closed for this document* |
  | `removed` | host/Manage only | no | *Removed from the Huddle* — kept in the archive until purge |

- **Order** and **display name** are editable; the `docId` never changes (it is the
  room id).
- ⚠ **Removing is not deleting.** A removed document's room, markups and PDF stay
  until the Huddle is purged, so a mistaken removal is undone by setting it back to
  `open`.

---

## A7. Finishing — archive, downloads, report: WHERE they are generated

### Recommendation: the HOST's Redline renders; the server stores and serves.

| Reason | |
|---|---|
| **The server has no PDF engine.** | Runtime deps are `zod` and `ws` (`README.md` "Requirements"). Flattening needs a PDF writer, appearance streams, §62's embedded fonts, measurement labels… |
| **Redline already has the exact code.** | `src/engine/export/exportPdf.ts` (both output modes), `summaryReport.ts`, `markupsExport.ts` (CSV). |
| **Two renderers drift.** | A server-side flattener would draw a markup differently from the Redline export the same attendee can make locally — two answers to "what does the markup look like", and this family's recurring defect class (`SHARED_UI.md`). |
| **Precedent.** | Published links already store a CLIENT-rendered artifact the server does not check (`publishedLink.ts:203-251`). |

Costs, stated: finishing needs the host online in Redline, and a large set takes
minutes (hence FINISHING, §A5); the archive's rendering is only as trustworthy as the
host's client (acceptable — the host is the party archiving their own review).
**Rejected alternative:** server-side rendering with `pdf-lib` + a vendored copy of
Redline's export engine — a new runtime dependency, a new vendored coupling larger
than all current ones, and the drift above. **Middle option, deferred:** CSV on the
server (it needs only the snapshots) — rejected for now because the CSV's columns
must match Redline's own CSV export byte-for-byte, which is one more coupling.

### What is produced per round

| Artifact | For whom | Produced |
|---|---|---|
| Each document **with editable annotations** (`<name>.pdf`) | email-link recipients | host's Redline, uploaded at finish |
| Each document **flattened** (`<name> (flattened).pdf`) | email-link recipients | host's Redline, uploaded at finish — only if the host ticks it (it doubles storage) |
| **Markup summary** — `report.csv` and `report.pdf` | everyone | host's Redline |
| **Final snapshot** per document (`GET …/documents/:docId/final?round=n`) | Redline attendees | server — it is data, not a rendering |

⚠ **Redline attendees do not need the uploaded PDFs**: they fetch the source PDF and
the final snapshot and render either mode LOCALLY with the same engine — so the
"flattened or editable" choice is always available to them even if the host did not
upload flattened copies. The uploaded artifacts exist for the email links, whose
recipients may not have Redline.

- Upload: `PUT /huddles/:id/rounds/:n/artifacts/:name` (host key), size cap as §A6.
  The manifest records name, hash, bytes, kind (`annotated` / `flattened` / `report`).
- The FINISHING → FINISHED transition happens when the host's client posts the
  manifest as complete. ⚠ The server verifies every manifest entry's hash against
  what it received; a missing artifact keeps it FINISHING.
- ⚠ **`MAX_ARTIFACT_BYTES` (32 MB) is not reused** — it is right for a published sheet
  export and wrong for a drawing set.

---

## A8. Retention — delete after N days

- Set by the host at finish (and changeable while FINISHED): **N days** or **keep until
  I delete it**. Recommended default **30 days**; §A12 Q-A5. `purge_at = finished_at +
  N days`. Reopen clears it.
- A **sweeper** runs hourly (and at boot): for every Huddle with `purge_at <= now`,
  in one transaction: delete its rooms' snapshots and op-logs, `huddle_*` rows, its
  published links and their artifacts, its round artifacts, and each `pdf/<hash>`
  blob **no longer referenced** by any other Huddle document or Plan Room version.
  Leaves a tombstone row (`state = purged`, title, dates) so a late link answers
  `410` with *"This Huddle was deleted on <date>"* rather than *"not found"*.
- ⚠ **New store methods are required, and none exist:** `deleteRoom(roomId)` (snapshot +
  oplog + history), `deleteBlob(key)`, and a blob reference count. `RoomStore`
  (`store.ts:36-49`) has only `put`/`get`. `RoomManager` must also refuse to re-hydrate
  a purged room that a stale client re-joins.
- ⚠ Transactional against in-flight uploads — the same hazard `VERSIONING.md` §8 names
  for its sweep: a PDF uploaded into a NEW Huddle one second before the sweep
  references a blob the sweep thinks is orphaned. Reference-count inside the same
  transaction as the delete.
- Optional **warning email** 3 days before purge to the host (§A9).
- ⚠ Cloud: retention is also bounded by the tenant's storage quota; a Huddle over quota
  is never purged early without the host being told.

---

## A9. Email — a NEW setting, self-hosted and cloud

### A9.1 Settings

| Self-hosted env | Meaning |
|---|---|
| `AMED_SMTP_URL` | `smtps://user:pass@host:465` or `smtp://…:587` (STARTTLS). Empty = email off. |
| `AMED_MAIL_FROM` | `"Amalgative Huddle" <huddle@firm.example>` |
| `AMED_PUBLIC_URL` | The URL recipients can reach this server at (`https://review.firm.example:8788`). ⚠ **Required for any link in an email** — the server cannot know its own reachable name behind NAT or Tailscale. |

Cloud: the operator's provider (recommend **Amazon SES** — the Terraform is already
AWS: ECS, RDS, S3, ElastiCache), configured once for the platform; tenants do not
configure mail. Self-hosted: plain SMTP, because every firm already has a relay
(Microsoft 365, Google Workspace, their own).

**Implementation choice (§A12 Q-A6):** add `nodemailer` as the one new runtime dep
(recommended — SMTP + STARTTLS + auth + MIME done right, zero transitive deps), or
hand-write a minimal SMTP client over `node:tls` (keeps the two-dependency posture;
costs correctness in the parts that bite — STARTTLS upgrade, AUTH mechanisms,
line-length and header encoding). An admin-page **Send test email** is required
either way; mail that silently fails is the failure mode of this feature.

### A9.2 What is sent

| Mail | To | When | Contains |
|---|---|---|---|
| Invite | each invited address | host invites | Huddle title, host name, server address, **join link** (`AMED_PUBLIC_URL/h/<code>`), password hint *"the host will tell you the password"* — ⚠ **never the password** |
| Verification code | the address being verified | first join, if required | 6 digits, 10-min expiry |
| **Finished** | invitees + verified attendees | FINISHED | per-document download links (annotated; flattened if produced), report link, retention date, *"links stop working on <date>"* |
| Reopened | invitees + verified attendees | reopen | round number, join link |
| Purge warning | host | 3 days before purge | date, how to extend |

- ⚠⚠ **Never mail an unverified, self-declared address.** In open mode an attendee can
  type any address; mailing it would make the server a relay that sends mail to
  whoever an anonymous joiner names. Open-mode attendees are mailed only after §A3.3
  verification.
  ✅ **DECIDED (owner, 2026-09-23): no mail to open-mode walk-ins, ever — not even a
  verification code.** Verifying one would mean mailing an address they typed, which is
  the relay this rule exists to prevent. So an open-mode attendee who was not also
  invited stays `verified: false` and gets no Finished or Reopened mail; the host shares
  download links with them directly (copyable text in Redline). `mail.ts`'s `mayMail`
  already refuses them (`not-invited`). The `Finished`/`Reopened` rows above therefore
  mean **invitees** (verified or not, per §A3.3) — "verified attendees" adds no one.
- **Download links are published links** (`publishedLink.ts`): stored, hashed, revocable,
  counted, expiring at `purge_at`. New capability value **`downloadArtifact`** —
  `LinkCapabilitySchema` is a `z.enum` (`publishedLink.ts:56`), so this is a
  **`PUBLISHED_LINK_SCHEMA_VERSION` minor bump** (`1.0.0 → 1.1.0`): additive; an old
  reader never sees one. One link per (recipient, artifact) so revoking one person's
  access does not revoke everyone's.
- ⚠ **A link works only for somebody who can reach the server.** On a LAN or Tailscale
  host that excludes most external recipients; the host UI says so (Redline §63.9).
- Every mail sent or failed is recorded in `huddle_events`. There is no bounce handling.
- Without email configured, every one of these becomes **copyable text in the host's
  Redline** (the invite text, the finish links). The feature degrades; it never
  pretends it sent something.

### A9.3 ⚠ Password hashing

`hashSecret` (`publishedLink.ts:95`) is **unsalted SHA-256** — adequate for a 256-bit
random token, **not** for a human-chosen password (a leaked table is a dictionary
attack). Huddle passwords, codes and host keys use **`scrypt`** from `node:crypto`
(no dependency) with a per-row salt. ⚠ The same weakness applies today to published-
link passwords; filed as a separate item rather than widened here.

---

## A10. WIRE changes — what bumps and what does not

⚠ **The envelope (`messages.ts`) is owned HERE and mirrored by Redline
(`src/ipc/collabProtocol.ts`) and Sequence (`src/sync/protocol.ts`)** — coupling (4).
A change starts here, lands, is pushed, and only then is mirrored.

| Change | Where | Bump? | Why |
|---|---|---|---|
| New server→client frame **`huddleState`** `{ t, huddleId, state, round, role, documents: [{docId, name, status, position}], attendees: [{name, role, verified}] }` — sent after `welcome` in the control room and on every change | `messages.ts` `ServerMsgSchema` | **No** | Additive. Redline's `parseServerFrame` reads an unknown `t` as `unknown` and logs it — **no disconnect** (`collabProtocol.ts` `parseServerFrame`); Sequence's mirror likewise. A separate frame rather than a field on `welcome`, because a widened `welcome` changes a frame every client already parses. |
| New server→client frame **`roomState`** `{ t, readOnly: boolean, reason }` in a document room | `messages.ts` | **No** | Same. Tells a live client its room went read-only (finish, lock) without a reconnect. |
| New `ERROR_CODES`: `huddle_finished` (non-fatal op refusal), `huddle_purged` (fatal), `document_locked` (non-fatal) | `messages.ts:444` | **No** | Both mirrors declare `code` as a plain string, deliberately (Redline `collabProtocol.ts:394-403`; Sequence `protocol.ts:137`), so a new code parses. Fatality is the wire's `fatal` flag, never the code. |
| New client→server frames | — | — | **None.** Management is HTTP (§A3.2, §A6, §A7). ⚠ This matters: `ClientMsgSchema` is a closed discriminated union, so a NEW client frame sent to an OLD server is refused as `bad_message` — the reason coupling (7) shipped servers-first. Keeping management off the socket removes that ordering hazard for everything except the mirror. |
| `hello` | — | **No** | The ticket travels in the existing `token` (§A3.2). |
| **`PROTOCOL_VERSION`** (`messages.ts:30`) | — | **No — and must not.** | It is an **exact-equality** gate (`host.ts:197`): bumping it refuses every existing Redline dev build and **every Sequence client**, for frames Sequence never reads. Bump only when an existing frame's MEANING changes. |
| **Markup `SCHEMA_VERSION`** | owned by Redline since 2026-09-09 | **No — and must not.** | No markup invariant field changes. ⚠ It is also the handshake gate for Sequence (`vendorDrift.test.ts` (4)); bumping it locks Sequence out — the `[OPEN]` trap in `FAMILY_LOG.md`. |
| New **`packages/protocol/src/huddle.ts`** — `HuddleStateSchema`, `HUDDLE_STATES`, `HUDDLE_ROLES` (`view/markup/manage`), `DOCUMENT_STATUSES`, the HTTP request/response schemas, **`HUDDLE_SCHEMA_VERSION = "1.0.0"`** | new file | new | The Huddle's records are **server-authored** (state machine, invites) and rendered by Redline — the (4)/(6) direction: **this repo owns the shape**, Redline mirrors it. |
| `LinkCapabilitySchema` gains `downloadArtifact` | `publishedLink.ts:56` | `PUBLISHED_LINK_SCHEMA_VERSION` minor | §A9.2 |
| **§63.5 "the host" (2026-10-02):** the join reply and `huddleState` gain optional `host` — the creator's DECLARED name (`HuddleRecord.host`, stored since 1.0.0 and until now sent only to the admin list) | `huddle.ts` | **`HUDDLE_SCHEMA_VERSION` 1.1.0 → 1.2.0** (minor) | Redline's My Huddles row is specified to show the host (`spec.md` §63.5) and could learn it only while the host was connected (`attendees` are the connected). ⚠ A declared name, not proof — the proven host is the `attendees` row with `role: "host"`. ⚠ Never on a refused join. |
| **§63.5 counts (2026-09-23):** `huddleState.documents[]` gains optional `pages`, `markups`, `viewers`; `huddleState.attendees[]` gains optional `looking: {docId, page?}`; the join reply gains optional `othersHere`; `PUT …/documents/<id>` accepts `?pages=N` | `huddle.ts` | **`HUDDLE_SCHEMA_VERSION` 1.0.0 → 1.1.0** (minor, the file's own rule for a new optional field) | Redline's mirror reads with `.passthrough()`, so an older Redline ignores all of it. ⚠ `pages` is the UPLOADER's claim, never parsed from the PDF here (parsing an untrusted file for a display number is not cheap or safe). ⚠ `markups` counts LIVE markups — a deleted one does not count — from the live room, else its stored snapshot. ⚠ `looking`/`viewers` come from document-room PRESENCE (`page` present = the document in front of that person); a cursor move on the same page pushes nothing. ⚠ All of it obeys `stateFor`'s per-recipient rule: a removed document's count, viewers, and ANYONE's `looking` at it are omitted below Manage. ⚠ Count changes are COALESCED to at most one push per `COUNTS_MIN_INTERVAL_MS` (500 ms) per Huddle; a structural change still pushes at once. ⚠ `othersHere` is true at the instant of the join only — nothing polls for it. Asserted in `apps/self-hosted/test/huddleCounts.e2e.test.ts`. |

### A10.1 Drift tests owed

- **`vendorDrift.test.ts` — a new coupling (11): Huddle.** Reads
  `amalgative_redline/src/ipc/huddleProtocol.ts` (the mirror Redline will add) and
  asserts `HUDDLE_SCHEMA_VERSION`, the state names, the role names and the document
  statuses are spelled identically — ⚠ **as field SETS, not only the version stamp**
  (the header of `vendorDrift.test.ts` records why a stamp alone was green through a
  real drift on coupling (10)).
- ⚠ **(4) today checks only Sequence's mirror.** Redline's envelope mirror is checked
  only from Redline's side (`collabProtocolDrift.test.ts`). Add **(4b)**: Redline's
  `PROTOCOL_VERSION` equals this repo's, and every frame name Redline's mirror claims
  (`huddleState`, `roomState` once added) exists in `ServerMsgSchema`.
- ⚠⚠ **Redline's drift test reads the servers repo at `origin/main`, not the checkout**
  (`collabProtocolDrift.test.ts`, deliberately — `docs/COLLAB_CLIENT.md` step 2). So the
  **servers commits must be MERGED AND PUSHED before Redline's mirror lands**, or
  Redline's gate is red (or, worse, compares against an envelope without the frames).
  This is the concrete meaning of "servers first" here.
- Both new tests must be **mutation-proved** (drift one spelling, watch it fail) per
  both repos' rules.

---

## A11. Build order and gates (servers repo)

Each step is `npm test` + `npm run typecheck` green, over real WebSockets with fakes.

1. **`huddle.ts` schemas + `HUDDLE_SCHEMA_VERSION`.** Gate: schema tests; strictness asserted.
2. **Storage**: tables §A2.1 in SQLite and memory stores; `deleteRoom`, `deleteBlob`,
   blob ref-count. Gate: a blob referenced by two Huddle documents survives deleting one.
3. **Create / join / ticket** (`POST /huddles`, `POST /huddles/join`), scrypt, rate
   limit. Gate: wrong password never distinguishes "no such code"; ticket admitted by a
   document room of the same Huddle and **refused by another Huddle's room**.
4. **Documents over HTTP** (upload streamed + hashed, fetch with ETag, status). Gate: a
   300 MB upload is refused at the cap without buffering; `locked` refuses ops with
   `document_locked` on a LIVE connection.
5. **Control room** `project:<huddleId>`: `huddleState` on join and on change. Gate: two
   clients, host adds a document, the other receives it without reconnecting.
6. **Finish / reopen** state machine, frozen clocks, round snapshots, live read-only.
   Gate: an op in flight across finish is refused; Round 1's final snapshot is byte-
   identical after Round 2 edits.
7. **Artifacts + manifest + published download links.** Gate: a manifest naming a hash
   the server never received keeps the Huddle FINISHING.
8. **Retention sweeper.** Gate: purge removes rooms, links, artifacts, orphan blobs; a
   stale client re-joining a purged room gets `huddle_purged`, and the room is NOT
   re-created empty.
9. **Email** (SMTP + test-send + events). Gate: against a local fake SMTP listener; an
   unverified open-mode address is never mailed.
10. **Drift tests (11) and (4b)**, mutation-proved.

⚠ `docs/CLIENT_INTEGRATION.md` gains a Huddle section in step 3's commit.

---

## A12. Open questions for the owner (Part A)

Each with options and a recommendation. Also listed in `amalgative_redline`
`docs/COLLAB_PLAN.md`.

- **Q-A1 — Cloud Huddles in 0.7.3?** (a) Self-hosted only; cloud when accounts exist.
  (b) Cloud with a pasted ticket, as `probe-cloud-ticket.mjs` does — nobody can obtain
  one. (c) Build accounts first. **Recommend (a)**; it is the only one that ships.
- **Q-A2 — Who may create a Huddle on self-hosted?** (a) Anyone with the join code.
  (b) A separate host code (`AMED_HOST_CODE`). (c) Admin token only. **Recommend (b).**
- **Q-A3 — Role set.** (a) View / Markup / Manage (+ Host). (b) Add Comment (needs a
  comment-only surface Redline lacks). (c) Markup / Manage only. **Recommend (a).**
- **Q-A4 — Document statuses.** (a) `open / locked / removed`. (b) Add review statuses
  (*In review, Reviewed, Approved*) — overlaps Record/Sequence review cycles, see §B5.
  (c) Free text. **Recommend (a)** for 0.7.3.
- **Q-A5 — Retention default.** (a) 30 days. (b) 90 days. (c) Keep until deleted.
  **Recommend (a)**, host-changeable, with "keep until I delete it" available on
  self-hosted.
- **Q-A6 — SMTP implementation.** (a) `nodemailer`. (b) Hand-written over `node:tls`.
  **Recommend (a).** Cloud provider: SES (recommended) vs Postmark/Resend.
- **Q-A7 — Require email verification by default when SMTP is configured?**
  (a) Required for Manage only. (b) Required for everyone. (c) Optional, host's choice.
  **Recommend (a)** — Manage is the role whose theft does damage.
- **Q-W1 — Control-room id.** (a) Reuse `project:<huddleId>` with an `h-` prefix.
  (b) Add a `huddle:` scope — a `RoomScopeSchema` change mirrored in both clients.
  **Recommend (a).**

---

# Part B — Plan Room (0.7.4)

> ⚠ **Made concrete in `docs/PLANROOM.md` (2026-09-23)** — tables, routes, lock modes,
> share links, retention and the OPEN Record seam. Where the two differ, `PLANROOM.md` is
> the later decision and says so in place. This Part is kept as the reasoning it came from.

## B1. What it is — and what it is not

A **Plan Room** is a lasting, shared store of a team's PDFs on the collaboration
server: **folders**, **check-out / check-in**, and a **version history** per file.
Huddles can be **started from** a Plan Room's documents, and a finished Huddle's
markups **flow back** into it.

It is **`docs/VERSIONING.md`'s design** (content-addressed objects, check-out locks,
diff by tree hash, restore as fresh ops — all settled 2026-07-27) with three additions
the owner asked for on 2026-09-22: **folders**, **per-file versions of the PDF bytes**,
and the **Huddle seam**. Where this section and `VERSIONING.md` differ, the difference
is named.

⚠⚠ **Kept THIN, and the boundary is a family decision, not a preference.** On
2026-07-28 a separate document-management product was rejected because the family
already had a document register (memory: *no separate DMS product*). The seam is §B5.

## B2. Model

```
PlanRoom ─┬─ Folder (a path; folders are rows, not a tree of objects)
          ├─ File  (path, current version, check-out holder?)
          │    └─ Version ×N  { n, pdfHash, markupTree?, author, at, note, source }
          └─ one control room  project:<planroomId>   (presence, check-out state)
```

- A **Version** is created by every **check-in** (and by upload). It records the PDF
  bytes' hash (`pdf/<sha256>`, shared with Huddles) and, optionally, a **markup tree**
  hash (`VERSIONING.md` §3's `tree`). ⚠ This is **per file**; `VERSIONING.md`'s
  *revision* is **whole-project** and owner-issued. Both exist; they are different
  objects (§B5 on naming).
- **Check-out** (Markup role and up): locks one file to one person, who downloads it,
  works on it **offline in their own Redline**, and **checks in** a new version (new
  PDF bytes and/or markups) with a note; or **undoes** the check-out. Others see
  *"Checked out by Sam since Tuesday"* and can open read-only. Owners force-release
  (`VERSIONING.md` §5, unchanged: expiry makes a lock breakable, never silently
  writable).
- ⚠ **Differs from `VERSIONING.md` §5**, which locks a *live doc room* and accepts the
  holder's ops. The Studio-Projects shape the owner described is **offline** check-out
  of the file itself. Recommended: build the offline form in 0.7.4; the live-room lock
  stays specified and unbuilt. §B7 Q-B2.
- **Folders** are paths (`/Architectural/Level 2/A-201.pdf`); create, rename, move,
  delete-if-empty. No per-folder permissions in 0.7.4 (Plan-Room-wide roles only).
- **Roles** reuse Part A's View / Markup / Manage / Host verbatim, on the same
  resolution path.
- **Transport:** PDFs over HTTP (§A6's reasons, and ⚠ **`VERSIONING.md` §7's
  `objects.put` over the socket cannot carry a PDF** — the frame cap is 512 KB; that
  document assumes `putBlob` without a transport that fits). Markup trees may use its
  `objects.have/put` diff-upload.

## B3. Starting a Huddle from the Plan Room

The host selects files (or a folder); the Huddle's documents reference
`pr-…/<path>@<version>` (`huddle_documents.source_ref`) and **share the blob** — no
copy. A file checked out by someone else can still be put in a Huddle (the Huddle
reviews the last checked-in version, and says which).

## B4. A finished Huddle flows back — RECOMMENDED: attach markups, not a new version

| Option | Effect | Verdict |
|---|---|---|
| **(a) Attach as a markup set on the reviewed version** | Version *n* of `A-201.pdf` gains *"Huddle: Level 2 review, Round 1 — 143 markups"*, a markup tree pinned to exactly the bytes that were reviewed | ✅ **Recommended** |
| (b) Check in a new version carrying the markups | Version *n+1* = same PDF bytes + Huddle markups | ❌ |

Why (a): **the drawing did not change** — a review is comments ON version *n*, and
minting *n+1* for it makes "latest version" mean "latest review", buries real
drawing changes among review rounds, and would collide with an in-progress check-out
(somebody holding the file would be overtaken by a version they did not make). A
markup set also survives a later version: the Plan Room shows *"reviewed at v3;
current is v5"*, which is precisely the question a reviewer asks. (b) remains
available as a deliberate host action: **"Check in the reviewed copy as a new
version"**, which requires the file not to be checked out by someone else.

Carry-back into the Plan Room is automatic at FINISHED when the Huddle was started
from it (the host can untick it in the Finish dialog). A Huddle's purge (§A8) does
**not** delete the attached markup sets — they belong to the Plan Room now — and the
blob reference count counts them.

## B5. ⚠⚠ The seam with Sequence — and a contradiction found while measuring

The brief said *"Sequence spec §10.5–§10.8 owns document control"*, and the workspace
`CLAUDE.md` and the *no separate DMS* memory say the same. **Measured 2026-09-22 that
is no longer true:** `amalgative_sequence/spec.md` §10 is now a pointer — *"MOVED TO
RECORD, 2026-08-28"* (`amalgative_sequence@75c605d`, *"The split with Record"*):
§10.5 → Record §2, §10.6 → Record §2.3, §10.7 → Record §2.4–2.5, §10.8 → Record §2.6.
**`Amalgative Record` is not present in this checkout**, so document-control
integration below is written against the pre-split design specification.

§10.5's own ownership table already draws the line, and the Plan Room fits it:

| | Owner |
|---|---|
| Which revision is current, who approved it, what it supersedes, issued-for status, transmittals, distribution matrix, controlled copies, review cycles and dispositions | **Record** (was Sequence §10.5–§10.8) |
| **The bytes, their versions, their durability, who may fetch them** | **The collaboration server** — i.e. the Plan Room |
| Viewing, marking up, comparing | **Redline** (Huddle is how several people do it at once) |

So the Plan Room is the **storage** half §10.5 always assigned to this repo, and must
not grow the **control** half. Concretely it does **not** have: revision codes (A, B,
C01), issued-for statuses, transmittals, distribution, approvals, disposition of
comments, or schedule links.

⚠⚠ **Overlaps the owner must rule on (§B7):**
1. **Folders vs §10.5's "There is no folder tree".** That clause is about the
   *register*: a folder is a worse classification than register columns. The Plan
   Room's folders are *storage* layout. Defensible — but it is exactly the drift
   `amalgative_sequence/plan.md` §9 names (*"document control drifts into building a
   DMS"*), from the other side. Q-B1.
2. **"Revision".** `VERSIONING.md` §3's whole-project *revision* is labelled `'Rev C'`,
   `'Issued for Construction'` — which is Record §2.3's *revision* + *issued-for*
   under the same name. Recommend: the Plan Room says **version** (per-file, per
   check-in) and **never** "revision"; `VERSIONING.md`'s whole-project revision is
   renamed **snapshot** or retired in favour of Record issuing revisions that POINT AT
   Plan Room versions. Q-B3.
3. **Huddle rounds vs §10.8 review cycles.** §10.8 step 2 is *"reviewers open the
   revision in Editor and mark it up"*; step 3 is consolidation. A Huddle IS a
   multi-reviewer markup round. Recommend: a Huddle is the **mechanism**; a Record
   review cycle, when Record exists, may **start** a Huddle and **read** its finished
   markups (it owns disposition, deduplication and the returned status). The Huddle
   never gets Approved / Revise-and-Resubmit. Q-B4.

## B6. Plan Room build order (after Part A lands)

1. `planroom` tables (plan rooms, folders as paths, files, versions, check-outs) +
   ref-counted blobs shared with Huddles. 2. HTTP API (list/browse, upload, download,
   check-out/in/undo, force-release, move/rename). 3. Control room presence + lock
   state frames (`planroomState`, additive, no bump — same reasoning as §A10).
   4. Start-Huddle-from-Plan-Room; finish-flows-back as markup sets (§B4).
   5. Drift test (12) for `planroom.ts`'s mirrored names. 6. `VERSIONING.md` updated
   to say what the Plan Room superseded, rather than left to disagree with it.

## B7. Open questions for the owner (Part B)

- **Q-B1 — Folders.** (a) Folders as storage paths, stated as not-a-register.
  (b) No folders; a flat list with tags/columns (§10.5's position). (c) Folders now,
  migrate to Record's register later. **Recommend (a)** — the owner asked for folders
  and Studio users expect them; the risk is named in the Plan Room's own doc.
- **Q-B2 — Check-out shape.** (a) Offline file check-out (Studio-like). (b)
  `VERSIONING.md`'s live-room lock. (c) Both. **Recommend (a)** for 0.7.4.
- **Q-B3 — The word "revision".** (a) Plan Room says "version"; "revision" is Record's.
  (b) Plan Room keeps `VERSIONING.md`'s "revision". **Recommend (a).**
- **Q-B4 — Huddle vs Record review cycle.** (a) Huddle is the mechanism, Record owns
  the workflow. (b) Huddles grow review outcomes. (c) Keep them unrelated. **Recommend
  (a).**
- **Q-B5 — Where does Record live?** It has no repo on this Mac or GitHub. Until it
  does, nothing can be vendored from it and no seam can be drift-tested. **Owner:
  create/push it or say where it is.**
- **Q-B6 — Finish flows back as** (a) markup set on the reviewed version (recommended,
  §B4) or (b) a new version.

---

# Part C — The additions over Bluebeam (owner, 2026-09-22) — server side

The owner selected sixteen improvements the same day. Behaviour is in Redline
`spec.md` §63.13–§63.20 and §64.8–§64.15; phases, dependencies and probes in Redline
`docs/COLLAB_PLAN.md`. This part says what each needs **here**. Phase = the Redline
patch that first exposes it; the server half always lands (and is pushed) first.

### New couplings these create — numbered after `vendorDrift.test.ts`'s ten

| # | Coupling | Owner of the shape | Mirrors | Direction note |
|---|---|---|---|---|
| **(11)** | Huddle records `packages/protocol/src/huddle.ts` | **servers** | Redline | (4)'s direction — server-authored state |
| **(12)** | Plan Room records `packages/protocol/src/planroom.ts` | **servers** | Redline | same |
| **(13)** | Markup → task link (C5) | **Sequence** authors `markupTask.ts` | servers vendor (validate ids + stamp, pass status through); Redline mirrors | ⚠ **three parties**; the first coupling between Redline and Sequence |
| **(14)** | Publish provenance (P7) | **servers** (the Plan Room's upload record) | Draft and Build mirror | ⚠ Draft ↔ Build already share an engine fork; provenance must be ONE schema both mirror, never two |

Each gets a `vendorDrift.test.ts` entry comparing **field sets**, not only a stamp,
mutation-proved, and each is added to `FAMILY_LOG.md` and the workspace `CLAUDE.md`
coupling list when it lands (not before — a coupling that exists only in a plan is
not one).

## Huddle additions

**C1 — Browser guests** (phase **W**, then **0.7.6**). ⚠ Three server-side blockers
before any browser can join a self-hosted Huddle, all measured:
1. **Mixed content.** The hosted web build is `https://redline.amalgative.com`
   (Redline `RELEASE.md`, 2026-09-14). A browser will not open `ws://` from an https
   page, and self-hosted serves `ws://` unless `AMED_TLS_CERT`/`AMED_TLS_KEY` are set
   (`README.md`). Chrome's Private Network Access additionally gates public-origin
   requests into a LAN address.
2. **CORS.** This server answers CORS **only** on `/admin/*`, deliberately
   (`server.ts:208-228`); `POST /huddles/join` from another origin is refused by the
   browser.
3. **Licence.** `README.md`'s pricing says the free tier *"Cannot host or join a
   server"*. A guest with *no licence* contradicts that rule as written. §C-Q1.

**Recommendation: the self-hosted server SERVES the guest client itself**, at
`/guest/`, same origin as its API and socket — so no CORS, no mixed content (a LAN
`http://` page may open `ws://` to itself), no PNA. It serves a **guest-mode build** of
Redline's web client, copied into the server's release. ⚠ That is a **packaging
coupling** (the servers release carries a Redline build) — the alternative is TLS +
a public CORS allow-list for `redline.amalgative.com`, which every self-hosted admin
must configure correctly. §C-Q2. Server work: static route, CSP for it, the guest's
join path (`POST /huddles/join` with a guest flag; guests are View or Markup, never
Manage), and a guest counter the host sees.

**C2 — Presenter mode** (**0.7.3** page-follow; **0.7.5** zoom/position-follow).
Page-follow needs **nothing here**: `PresenceSchema.page` exists (`messages.ts:51-58`).
Zoom-and-position follow needs an optional `view: { page, zoom, cx, cy }` on
`PresenceSchema` — ⚠ an **envelope change** (coupling 4): additive and optional, no
`PROTOCOL_VERSION` bump, but **this server's zod object STRIPS unknown fields**, so a
client sending `view` to an old server loses it silently. Servers first. The
*presenter* is a Huddle fact (`huddleState.presenter`, set by host/Manage), not a
presence claim — otherwise anybody could declare themselves the presenter.

**C3 — Works offline** (**0.7.3** correctness floor; **0.7.5** full offline). Two
server defects make offline edits unsafe **today**, both measured:
- **Tombstones are swept after 5 minutes** (`sync-core/src/room.ts:69`,
  `tombstoneGraceMs: 5 * 60_000`, swept by `roomManager.ts:209`). A client offline
  for longer, holding a queued `put` for a markup someone else deleted, **resurrects
  it** on reconnect — the tombstone that would have stopped it is gone. ⚠ **This is a
  0.7.3 requirement, not an addition**: a six-minute Wi-Fi drop in a Huddle hits it.
  Huddle rooms keep tombstones **for the life of the round** (they are small: an id and
  a stamp), and they must survive a snapshot/eviction/restart.
  ✅ **BUILT 2026-09-23.** Huddle rooms never sweep (`RoomManagerConfig.graceFor`, set by
  the self-hosted server; the rooms go whole at purge), and EVERY room now persists its
  markup tombstones (`RoomSnapshot.markupTombstones`, persistence-only like `comments`) —
  which also closed a hole wider than the one measured: the snapshot carried only live
  markups, so any restart at all forgot every deletion. ⚠ **Sequence's sheet ROWS have
  the same restart hole** (`sheetRows` tombstones are swept and not persisted); not
  touched here — it is Sequence's path, and owed there.
- **The op-log holds 5,000 ops** (`room.ts:68`). A live drag is ~12 ops
  (`amalgative_redline` `docs/COLLAB_CLIENT.md`), so a busy room turns over its window
  in minutes; a reconnect outside it gets a full `welcome` (correct, and Redline
  already handles it) — no server change, but the client's offline merge must not rely
  on `since` covering a long absence.
Full offline (0.7.5) is otherwise a CLIENT feature: the queue survives an app restart,
and on reconnect the losing edits are shown. Nothing new on the wire.

**C4 — Round-over-round** (**0.7.5**). Server: rounds already keep each round's final
snapshot (§A5); add a per-markup **carry state** for Round *n+1* — `carried` /
`resolved` / `re-raised` — authored by host/Manage, stored beside the round
(`huddle_round_items(huddle_id, round, markup_id, state, by, at)`), sent in
`huddleState`. Replacing a document with a new revision in Round 2 needs **document
versions** (`huddle_documents` gains `version`), which is the Plan Room's model
(§B2) — hence after 0.7.4. The overlay compare is client-side (Redline
`src/engine/compare/`); the server stores nothing for it.

**C5 — Markup → Sequence task** (**0.7.8 or later**; needs Sequence work).
Coupling **(13)**. The link `{ linkId, markupRef: {huddleId|planroomId, docId, markupId},
taskRef: {workspace, sheetId, rowId}, stamp }` is stored here and fanned to both
products. ⚠⚠ **Status "synced both ways" must have ONE source of truth**: the
authoritative status, assignee and due date are **cells on Sequence's row** (A5:
`row.cells` are authored values — these are authored in Sequence). A status change
made in Redline is sent as a `taskEdit` which **this server converts into an ordinary
sheet cell op** attributed to the Redline user and **checked against that user's
sheet grant** (`resolveGrant`, coupling 5) — so a subcontractor who cannot edit the
Status column in Sequence cannot edit it from Redline either. ⚠ The rejected design
is a status field on the link that both products write: two authors of one value is
the whole-object LWW race coupling (7) exists to avoid. Needs: the link schema
(Sequence), a `taskEdit` client frame (a NEW client frame → **servers first**, or it is
refused `bad_message`), and Sequence's room and Redline's Huddle on the **same
server and workspace**.

**C6 — AI finish summary** (**0.7.6**). **Nothing here** — the summary is produced by
the host's Redline through its own AI configuration (§H1.6's gate; keyed AI is desktop-
only by design) and uploaded as one more round artifact (§A7, kind `summary`). ⚠ The
server must never call an AI provider: it would send every attendee's markups to a
third party on the host's behalf, from a machine whose operator may not know it.

**C7 — Finer permissions** (**0.7.4** document-level; **0.7.8+** page/layer).
- *Document-level* is cheap and reuses the room boundary: an invite may carry a
  `docIds` allow-list; the authorizer refuses a document room outside it, the control
  room's `huddleState` omits those documents, the PDF route refuses them. No permission-
  model change.
- *Page- and layer-level* is expensive: the room must **narrow markup ops, snapshots
  and presence per reader** (the pattern `sheetPermissions.ts` applies to sheet rows —
  one narrowing site), **and** the PDF itself must be served as a page subset, which
  the server cannot produce (no PDF engine, §A7) — so the host's client uploads
  per-audience page-subset PDFs. ⚠ Hiding pages but serving the whole PDF is not a
  permission; the UI must not offer page-level until the bytes are narrowed too.
- ⚠ The permission model's `SCOPES` (`permissionModel.ts:79`) have no document, page
  or layer. Adding them is a **coupling (5) change that starts in Sequence**; the
  Huddle-local allow-list above avoids it. §C-Q3.

**C8 — Schedule + agenda** (**0.7.6**). Server: `huddles.starts_at`,
`huddles.auto_finish_at` (the sweeper of §A8 also performs auto-finish: freeze →
FINISHING, then the artifacts wait for the host's client — ⚠ **auto-finish can freeze
but cannot render**, §A7), reminder emails (§A9) at host-chosen offsets, and an
**agenda**: an ordered list of `{docId, page?, title, minutes?, state: pending|current|
done}` stored per round and sent in `huddleState`. Progress is agenda state, authored by
host/Manage — not inferred from markup counts.

## Plan Room additions

**P1 — Automatic compare on check-in** (**0.7.5**). Client-side (the checking-in
Redline runs `src/engine/compare/`), uploaded as a **compare sidecar** on the new
version: changed regions per page `{page, rects[]}` + the version pair. Server stores
and serves it; never computes it. A version checked in from a client without compare
(web, older build) has no sidecar and the UI says *"not compared"*.

**P2 — Locking: both modes** (**0.7.4**, part of check-out). Per Plan Room default,
overridable per check-out **only toward stricter**:
- **Drawing lock** (recommended default): the PDF bytes are locked to the holder; the
  file's **markup room stays writable** for everyone with Markup; markups are stored
  separately (the file's markup tree / room), so a check-in of new bytes does not touch
  them (and P3 migrates them).
- **Whole-document lock** (Bluebeam-style): bytes **and** markups locked; the markup
  room is read-only for everyone but the holder; the holder's offline markups arrive
  at check-in.
Server: `checkouts.mode`, the room write gate consults it (the same live read-only
mechanism as §A5). §C-Q4.

**P3 — Slip-sheet on check-in** (**0.7.5**, after P1). Client-side: markups whose
bounds fall entirely in regions P1 found unchanged migrate to the new version; the
rest migrate **flagged** (`needsReview`) rather than dropped. Redline already has a
slip-sheet engine (`batch.slipSheet`). Server: the migration is a set of ordinary ops
into the file's markup room, attributed to the person checking in, plus a flag list on
the version.

**P4 — Reads title blocks** (**0.7.7**). Client-side: no title-block reader exists in
Redline today (measured: nothing under `src/engine` for it); text comes from the text
layer, or OCR for scans (desktop only). Server: store `{sheetNumber, sheetName,
revision}` per version as **suggestions** the uploader confirms. Auto sheet links use
Redline's built link engine (`src/engine/links/`). ⚠ "revision" read off a title block
is Record's vocabulary (§B5) — stored as *read text*, never as a controlled revision.

**P5 — Search everything** (**0.7.6**). The server cannot extract text (§A7). The
uploading client sends a **per-page text sidecar** with every version (OCR text for
scans, desktop only; a web upload of a scan has no text and says so). Index: SQLite
FTS5 on self-hosted (bundled in `node:sqlite` builds — ⚠ verify on Node 22.6, the
repo's floor), Postgres full-text on cloud. Results are filtered by the reader's
access (C7), and include Huddle markup text.

**P6 — Share links** (**0.7.4**). Reuse §14.3's published links (`publishedLink.ts`,
routes `server.ts:389-438`) with capability `downloadArtifact` (§A9.2) pointed at a
file version's blob — expiry, password, no-download, access counts, revocation all
exist. ⚠ **No-download is a request, not DRM**: `noDownload` sets
`content-disposition: inline` (`publishedLink.ts:316`) and a browser can still save
what it displays. The UI must say so. Passwords move to scrypt (§A9.3).

**P7 — Draft/Build publish** (**0.7.8 or later**; needs Draft and Build work).
Coupling **(14)**. Draft or Build publishes sheets to a Plan Room over the same HTTP
upload with a **provenance** record: `{ product: "draft"|"build", productVersion,
sourceFile, sourceHash, sheetId, generatedAt, publishedBy }`. The Plan Room shows it and
never interprets it (it is Draft's/Build's meaning, the Draft/Build boundary rule).
⚠ Build's sheets are generated from Draft's engine (the fork); one provenance schema,
mirrored by both, or the fork's §5.1 rule (*the entity unions must never differ*) has a
sibling violation in the publish path.

**P8 — Retention + legal hold** (**0.7.4** data location & retention; **0.7.6** legal
hold).
- **Data location** is stated, not configured: self-hosted = `AMED_DATA_DIR` on the
  host's disk (`config.ts:48`); cloud = the deployment's AWS region (one region today).
- **Retention per Plan Room** (and per folder): delete **old versions** older than N
  days, keeping the current version and any version a markup set, Huddle, or share link
  references. Default **keep forever** (`VERSIONING.md` §11 decision 2 — unchanged).
- **Legal hold** (admin only, on a Plan Room, folder or Huddle): suspends **every**
  delete that would touch held content — retention, Huddle purge (§A8), user deletes,
  blob sweep. Hold and release are audited. ⚠ The §A8 sweeper and the blob ref-count
  must consult holds **inside the same transaction**; a hold checked outside it can be
  raced by a purge already in flight.

### Open questions (Part C) — also in the report

- **§C-Q1 — Guest licensing.** (a) Guests join free; the HOST's licence covers them.
  (b) Guests need a free-tier acceptance of the EULA only. (c) Guests need a licence.
  **Recommend (a)+(b)**: host-licensed, EULA accepted per browser (the web preview's
  existing rule) — and amend `README.md`'s pricing sentence.
- **§C-Q2 — Where guests load the client.** (a) Served by the self-hosted server
  (same origin). (b) `redline.amalgative.com` + TLS + CORS allow-list. (c) Both.
  **Recommend (a)** for self-hosted, (b) for cloud.
- **§C-Q3 — Finer permissions.** (a) Huddle-local document allow-list now, page/layer
  later. (b) Add `document/page/layer` scopes to the permission model (Sequence change).
  **Recommend (a).**
- **§C-Q4 — Plan Room lock default.** (a) Drawing lock. (b) Whole-document lock.
  **Recommend (a)** — markups are the team's conversation about the drawing and are
  stored separately; locking them because one person is revising the PDF stops review.
  Bluebeam users get (b) one click away.
- **§C-Q5 — Markup→task status.** (a) Sequence's row cell is authoritative; Redline
  edits become sheet ops (recommended). (b) A shared status on the link.
- **§C-Q6 — Auto-finish with no host online.** (a) Freeze and wait for the host to
  render (recommended). (b) Freeze and publish snapshots only (no PDFs) to email.
