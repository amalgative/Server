# The Plan Room — server design (Redline 0.7.4, phase P1)

> **Status: BUILT on branch `next/planroom` (2026-09-23), self-hosted only — §9.1 is the
> as-built account.** Written
> 2026-09-23 against `origin/main` `5c591d7` (which carries Huddle). Every "exists"
> claim below was measured at that commit and carries a `file:line`; re-measure before
> building from one, because pins slide. §9 records what was built and where it
> differs from this text.
>
> **Companions:** `amalgative_redline` `spec.md` §64 (behaviour) and §63 (Huddle, which
> the Plan Room feeds); `docs/COLLAB_PLAN.md` there ("Phase P1 — Plan Room core").
> **Builds on:** `docs/HUDDLE.md` Part B (the model this file makes concrete) and
> `docs/VERSIONING.md` §5 (check-out, settled 2026-07-27).
> ⚠ **Where this file and `HUDDLE.md` Part B differ, this file is the later decision** and
> says so in place.

---

## 0. What a Plan Room is, in one paragraph

A **Plan Room** is a lasting, shared store of a team's PDFs on a self-hosted
collaboration server: a **folder tree**, **files**, a **version history** per file,
**check-out / check-in** with two lock modes, **share links**, and **retention**. It is
joined like a Huddle (code, optional password, a name) with the same four roles, and it
never finishes. Huddles are **started from** its files, and a finished Huddle's markups
come **back** as a named markup set on the exact version that was reviewed.

⚠⚠ **It is storage with a history, and it is kept thin on purpose.** Everything that
makes a document *controlled* — revision codes, issued-for status, transmittals,
approvals, review dispositions — belongs to the family's document-control product,
**Record**. The seam is §8, and it is OPEN.

Names (`HUDDLE.md` §0, unchanged): the user sees **Plan Room**; the code says
`planroom`, ids are `pr-<16 base32>`, HTTP lives under `/planrooms/…`. ⚠ **Never
shorten it to "room"** in code, logs or docs — "room" is the sync unit, and a Plan Room
owns several. The word is **version**, never "revision" (§64.1, §8).

---

## 1. Exists vs missing — measured at `5c591d7`

| Needed | Exists | Missing |
|---|---|---|
| Content-addressed PDF blobs | `pdf/<sha256>` in `blobs` (`packages/storage/src/sqlite.ts:84`), written only by `addHuddleDocument`; `pdfBlobKey` (`huddles.ts`) | ⚠⚠ **The reference count sees Huddles ONLY** (`sqlite.ts:800` `pdfReferencesNow` counts `huddle_documents`). The moment a Plan Room version shares a blob with a Huddle document, **purging that Huddle would delete a PDF the Plan Room still names.** Both counts must become one count (§6). |
| Streaming, capped, hashed upload | `readPdfCapped` (`apps/self-hosted/src/server.ts:1023`) — declared-length refusal, chunked cut-off, drain-then-close | A client-declared hash to check the body against (§4.3) |
| Join by code + password, host key, tickets, roles re-resolved per call | Huddle's service (`apps/self-hosted/src/huddles.ts`): scrypt `hashSecret`/`secretMatches`, `newCode`, keyed code lookup, HMAC tickets tagged `kind:"huddle"`, `currentRole` re-resolution | Nothing Plan-Room-shaped. ⚠ The Huddle ticket checker refuses any `kind` but `"huddle"`, so a separate kind cannot be confused with it |
| Rooms that only a ticket opens | Huddle branch of the authorizer runs BEFORE the join-code check (`server.ts:132`) | ⚠⚠ **`doc:pr-…/…` falls through to the SERVER join code today** (`server.ts:139`). Harmless while no Plan Room exists; a hole the day one does. The Plan Room branch must sit beside the Huddle one (§5.1) |
| Live refusal of ops | `writeGate` asked on every op with the connection's context (`packages/ws-host/src/host.ts:411`); `document_locked` is a non-fatal code (`packages/protocol/src/messages.ts:475`); `roomState` frame (`protocol/src/huddle.ts:464`) | A gate that knows about check-outs |
| Tombstones that outlive an offline week | `graceFor` (`server.ts:86`) — Huddle rooms never sweep | Plan Room rooms still sweep at 5 minutes (`sync-core/src/room.ts:70`) |
| Revocable, counted, hashed links | `PublishedLink` (`protocol/src/publishedLink.ts`), `linkVerdict` (`:143`), rate limiter, `/p/` and `/d/` routes | A capability that serves a Plan Room file (`LinkCapabilitySchema`, `:61`, is a closed enum); ⚠ link passwords are **unsalted SHA-256** (`:107`) — `HUDDLE.md` §A9.3 |
| Retention sweeper | Huddle's hourly sweep (`apps/self-hosted/src/huddleSweeper.ts`) | Version retention (§6) |
| Check-out | Specified in `VERSIONING.md` §5 for a LIVE room | ⛔ Entirely |
| Folders, files, versions, markup sets | — | ⛔ Entirely |
| CORS for a webview client | `/huddles` answers preflights (`server.ts:337`) incl. `If-None-Match`, exposes `ETag` | The same for `/planrooms` |

---

## 2. Model

```
PlanRoom ─┬─ Folder ×N        (a PATH; rows, not a tree of objects)
          ├─ File ×N          (folder, name, position, current version, check-out?)
          │    ├─ Version ×N  { n, pdfHash, bytes, author, at, note, removedAt? }
          │    ├─ MarkupSet ×N (a finished Huddle round's markups, pinned to ONE version)
          │    └─ one markup room: doc:<planroomId>/<fileId>
          ├─ Invite ×N        (email → view | markup | manage)
          ├─ Share ×N         (a published link to ONE version)
          ├─ Review ×N        (this version was put in that Huddle as that document)
          └─ Event ×N         (append-only audit)
          + control room project:<planroomId> (presence only in P1)
```

### 2.1 Tables (SQLite; the memory store mirrors them)

```sql
planrooms          (id PK, title, host, host_key_hash, mode, open_role, code_hash,
                    code_lookup UNIQUE, password_hash, state 'open'|'deleted',
                    lock_mode 'drawing'|'document', retention_days NULL=keep all,
                    stale_days, created_at, updated_at, deleted_at)
planroom_folders   (planroom_id, path, created_at, created_by, PK(planroom_id, path))
planroom_files     (planroom_id, file_id, folder, name, position, current_version,
                    added_by, added_at,
                    checkout_holder, checkout_since, checkout_mode, checkout_note,
                    PK(planroom_id, file_id))
planroom_versions  (planroom_id, file_id, version, pdf_hash, bytes, author, at, note,
                    removed_at, PK(planroom_id, file_id, version))   -- index pdf_hash
planroom_invites   (planroom_id, email, role, invited_at, PK(planroom_id, email))
planroom_shares    (link_id PK, planroom_id, file_id, version, password_hash, -- scrypt; §7
                    expires_at, revoked_at)          -- also the retention PIN
planroom_reviews   (planroom_id, file_id, version, huddle_id, doc_id, at, by,
                    PK(huddle_id, doc_id))
planroom_markup_sets (id PK, planroom_id, file_id, version, name, huddle_id, round,
                    doc_id, markups, at, UNIQUE(huddle_id, round, doc_id))
planroom_events    (planroom_id, at, who, what, detail)
```

- **Folders are paths**, `/Architectural/Level 2` — ⚠ `HUDDLE.md` Q-B1 recommendation (a),
  adopted as the working assumption and still the owner's to confirm. The root `/`
  always exists and has no row. A file's `folder` names one. Create, rename (which is
  also move — it rewrites every path under it in one transaction), delete-if-empty.
- **A file's id is server-minted** (`f-` + 12 base32) and never changes: it is the
  markup room's `docId`, so a rename or a move never strands a file's markups. Its
  **name** is unique within its folder, case-insensitively — two `A-201.pdf` side by
  side is how people open the wrong one.
- **A version is immutable** once written. Retention (§6) does not delete the ROW: it
  sets `removed_at` and releases the bytes, so the history still says *"v2 — removed by
  retention on 3 March"* rather than silently skipping a number.
- ⚠ **Markups are on the FILE, not on a version** (§64.1: *"they survive a new
  version"*). One live markup room per file. Migrating them over changed regions is
  §64.9's slip-sheet — client-side, 0.7.5 — and nothing here pretends to do it.
- **The check-out lives on the file row**: one lock per file (§64.3 — never per page or
  layer). `checkout_mode` records the mode THIS check-out took (§4.2).

---

## 3. Access — joined like a Huddle

### 3.1 Create

`POST /planrooms { title, identity, hostCode?, mode, openRole, password?, lockMode,
retentionDays, staleDays }` — ⚠ **who may create is Huddle's rule, verbatim, and the
SAME list**: the server admin (bearer token), the shared `AMED_HOST_CODE`, or a personal
host code the admin issued (`/admin/huddle-hosts`). One list, because the question
*"who may put files on this server's disk"* has one answer; a second list would be a
second thing for the admin to forget. ⚠ Open question Q-P6.

Returns `{ planroomId, code, hostKey }` — **shown once**; only scrypt hashes are stored.

### 3.2 Join

`POST /planrooms/join { code, identity, password?, hostKey? }` →
`{ planroomId, ticket, role, verified: false, title, state, lockMode, storedAt }`.

- Refusal order is `publishedLink.ts`'s and Huddle's: **validity before password**. A
  code that matches nothing answers exactly like a wrong one (`bad-code`, 401) after the
  same scrypt work; only a correct code learns `deleted` (410) or that a password exists.
- Rate-limited per source address before the body is read.
- **The ticket** is an HMAC over the claims, **tagged `kind: "planroom"`, signed with a
  key derived for Plan Rooms** from the server's persisted secret — so a Plan Room ticket
  can never open a Huddle and a Huddle ticket can never open a Plan Room, even though one
  secret file backs both. TTL 10 minutes; join again for a new one.
- ⚠⚠ **`verified` is always `false` in P1.** Email verification (Huddle §A3.3) is not
  built for Plan Rooms; on this server a name is a claim, and every surface must say so
  (§63.9's wording applies unchanged). Q-P5.

### 3.3 Roles — Huddle's four, and the table that decides every action

| Action | Least role |
|---|---|
| open / download a version, list, history, read a markup set | **view** |
| write markups in a file's room (subject to the lock, §4) | **markup** |
| check out, check in, undo **one's own** check-out | **markup** |
| add a file, folders (create / rename-move / delete-empty), rename / move / reorder / delete a file, share links, invites below Manage, mode, start a Huddle, remove a markup set | **manage** |
| grant or revoke Manage, lock-mode default, retention, stale threshold, **break someone else's check-out**, delete the Plan Room | **host** |

`PLANROOM_ACTIONS` in `planroom.ts` is this table, read by the server that enforces
and by the client that shows buttons (Huddle's one-table rule). ⚠ Every HTTP call and
every op **re-resolves** the person's role from the invite list (Huddle's
`currentRole` rule, §A5.1): a demotion holds from the next thing they do, and only
`host` — proved by the key — is taken from the ticket.

---

## 4. Check-out and check-in — the two lock modes (§64.3)

### 4.1 The shape: OFFLINE file check-out

`HUDDLE.md` Q-B2 recommended (a): the Studio-Projects shape, where the holder takes the
FILE away, works in their own Redline, and brings back **new PDF bytes**. Adopted.
`VERSIONING.md` §5's live-room lock is not built and is superseded for the Plan Room.

| Call | Who | Effect |
|---|---|---|
| `POST /planrooms/:id/files/:fileId/checkout { mode?, note? }` | markup | Takes the lock. 409 **naming the holder and since when** if taken. |
| `PUT  /planrooms/:id/files/:fileId/checkin?sha256=&note=` (PDF body) | the holder | New bytes → a new version, and the lock is released, in ONE transaction. Bytes identical to the current version → **no version** (a version means the drawing changed); the lock is released and the reply says `unchanged: true`. |
| `POST /planrooms/:id/files/:fileId/undo-checkout` | the holder | Releases; nothing published. |
| `POST /planrooms/:id/files/:fileId/break-checkout { confirm }` | host | Without `confirm: true` answers **409 with the holder, since, whether it is stale, and the warning** that the holder's unpublished work is lost. With it, releases and records who broke whose lock. |

- ⚠ **A version is made only by check-in** (and by the first upload). There is no
  "upload a new version" that skips the lock — that route would make the lock advisory.
- ⚠ **A lock never evaporates.** `stale` (since + `staleDays`, default 7) is REPORTED —
  it is what makes a check-out *breakable* in the UI — and nothing ever releases a lock
  on a timer. Q-P3 asks whether the host may break a lock that is NOT yet stale;
  `VERSIONING.md` §5 (settled) says an owner can force-release any lock, so the server
  allows it, with the same warning.
- ⚠ **Every refusal names the holder**: *"Checked out by sam@firm since 2026-09-20"*.
  A refusal that does not generates a phone call every time (§64.3).

### 4.2 The two modes

| Mode | PDF bytes | Markup room | Default |
|---|---|---|---|
| `drawing` | only the holder may check in | **open to everyone with Markup** | ✅ (owner, Q10 of `COLLAB_PLAN.md` §5, recommended) |
| `document` | only the holder may check in | **read-only for everyone but the holder** | — |

- The Plan Room carries a default (`lockMode`, host-set). A check-out may **tighten** it
  (`drawing` → `document`) and is refused if it asks to loosen it (§64.3: *"never
  loosened by the person taking it"*).
- ⚠⚠ **The markup lock is enforced where the ops land**: the room's `writeGate` refuses a
  non-holder's op with `document_locked` and a message naming the holder, on a LIVE
  connection, from the next op after the check-out. A `roomState { readOnly, reason:
  "locked" }` frame is pushed to each connected non-holder when the lock is taken and
  `{ readOnly: false }` when it goes — the explanation, never the enforcement. The
  holder is sent nothing: their room did not change.
- ⚠ **No synchronous gate is needed here, unlike Huddle's finish.** Huddle's
  `writeGateNow` exists because a finish takes an ARCHIVE at an instant; an op landing
  a microtask after it would be missing from the archive. A check-out takes no snapshot,
  so an op that passes the gate a microtask before the lock is exactly an op that
  landed a microtask earlier. Nothing is lost either way.
- ⚠ **The holder's identity is a CLAIM** on self-hosted: anyone with the code who types
  the holder's name holds their lock. That is §3.2's property, not a new one.

### 4.3 Uploads are hash-checked

Every upload (`PUT /planrooms/:id/files?folder=&name=&sha256=`) and every check-in
carries the client's `sha256` of the bytes it meant to send. The server hashes while
reading (`readPdfCapped`), and a mismatch is **422 and nothing is stored**. The ETag of
a download is that same hash. Cap: `AMED_MAX_PDF_MB` (default 250), shared with Huddle.
The `%PDF-` magic is checked, as Huddle does.

---

## 5. Rooms and the wire

### 5.1 Admission

- A file's markup room is `doc:<planroomId>/<fileId>`; the Plan Room's control room is
  `project:<planroomId>`. Both are in the `project` slot Huddle already shares with
  Sequence, kept apart by the `pr-` prefix (`huddle.ts:49`'s rule, which already names
  `pr-`).
- ⚠⚠ **A Plan Room room is admitted by a Plan Room ticket and nothing else.** The
  authorizer's Plan Room branch sits beside the Huddle branch, BEFORE the join-code
  check, and returns a verdict for every room that claims a `pr-` id — a malformed one is
  refused, never handed to the server code. A document room must name a file that exists.
- The control room carries **presence only** in P1: every op kind is refused there.
- A file's room is a MARKUP room: sheet, comment and Draft frames are refused in it.

### 5.2 What does NOT change on the wire — deliberately

- **No new frame.** `messages.ts` is untouched: `roomState` (coupling 11) and
  `document_locked` already say what a whole-document lock needs to say. A
  `planroomState` frame (live file list, live check-out state — `HUDDLE.md` §B6 step 3)
  is **not built**; the client re-reads `GET /planrooms/:id` when it needs the list.
  Q-P7.
- **`PROTOCOL_VERSION`, the markup `SCHEMA_VERSION`, `HelloSchema` — unchanged.** The
  ticket rides in `hello.token`.
- **No new client→server frame**; management is HTTP.
- `PUBLISHED_LINK_SCHEMA_VERSION` 1.1.0 → **1.2.0** (minor): one new capability,
  `shareFile` (§7). Nothing outside this repo mirrors `LinkCapabilitySchema` (measured:
  no hit in Redline or Sequence).

### 5.3 Coupling (12) — THIS repo owns the shape

`packages/protocol/src/planroom.ts` carries `PLANROOM_SCHEMA_VERSION`, the enumerations
(`PLANROOM_STATES`, `PLANROOM_ROLES`, `PLANROOM_INVITE_ROLES`, `LOCK_MODES`,
`PLANROOM_MODES`, `PLANROOM_JOIN_REFUSALS`), `PLANROOM_ACTIONS`, and the HTTP schemas —
**strict requests, passthrough responses**, the discipline Redline's Huddle mirror
already uses. Redline mirrors it. ⚠ **No `vendorDrift` entry lands with it**: a drift
test written before Redline's `planroomProtocol.ts` exists can only skip, and the
family's gate fails on a skip. It lands WITH Redline's mirror, after this branch is on
`origin/main` (the order is mechanical — `COLLAB_PLAN.md` §0 rule 1).

---

## 6. Retention and where the data is (§64.14 — retention 0.7.4)

- **Where it is** is part of every join and `GET /planrooms/:id`:
  `storedAt: { kind: "self-hosted", folder: <the server's data directory> }`. This
  product's answer to *"where is our data"* is *"the computer you chose"*, and the
  interface should say it.
- **Retention is per Plan Room**: `retentionDays` = `null` (**keep everything, the
  default** — `VERSIONING.md` §11 decision 2) or 1–3650. A version is removed when ALL of:
  - it is **not the current** version;
  - it has been **superseded for N days** — measured from when the NEXT version arrived,
    not from when it was made. ⚠ A deliberate reading of *"older than N days"*: with the
    literal reading a 100-day-old v1 superseded yesterday would vanish overnight.
    Q-P4;
  - no **live share link** names it (unrevoked, unexpired);
  - no **markup set** is pinned to it;
  - no **Huddle** that still exists reviews it (`planroom_reviews` whose Huddle is not
    a tombstone).
- Removal sets `removed_at`, and releases the blob **only if nothing else — no other
  version, no Huddle document — names those bytes**. The count and the delete run in one
  synchronous transaction, the Huddle purge's rule (§A8's in-flight hazard).
- ⚠⚠ **The one count.** `pdfReferencesNow` counts Huddle documents **and** live Plan
  Room versions, and BOTH purges use it. Before this change a Huddle purge could delete
  a PDF a Plan Room still names; that is asserted, and mutation-proved, in the storage
  tests.
- Folder-level retention (§64.14 *"or folder"*): **not in P1** — Plan-Room-wide only.
- **Legal hold** is 0.7.6 and not built. ⚠ When it is, every delete above — retention,
  a person's delete, the Huddle purge — must consult it INSIDE the same transaction.
- The sweep runs hourly and at boot, beside Huddle's.

---

## 7. Share links (§64.12)

- `POST /planrooms/:id/shares { fileId, version?, expiresAt?, password?, noDownload? }`
  (manage) → `{ id, path: "/s/<token>", url? }` — ⚠ **the token is shown ONCE**; only its
  SHA-256 is stored (a 256-bit random token needs nothing slower). `version` defaults to
  the current one **at mint time**: a link names bytes, and a link that silently started
  serving a newer drawing would be a different document under an old URL.
- **Reuses the published-link mechanism**: the row is a `PublishedLink` with capability
  **`shareFile`**, target `planroom:<planroomId>/<fileId>@<version>` — revocation,
  expiry, access counts and the rate limiter are the existing ones; `linkVerdict`
  answers revoked/expired/wrong-capability BEFORE any password.
- ⚠⚠ **The password is scrypt, not the link table's SHA-256** (`HUDDLE.md` §A9.3: a
  human-chosen password in an unsalted fast hash is a dictionary attack waiting for a
  leaked table). It lives in `planroom_shares.password_hash`, keyed by the link id, and
  the link row itself carries no `passwordHash`. The order holds: validity first, then
  the password.
- `GET /s/<token>` serves the PDF; `POST /s/<token>` is the password form. ⚠ **Its own
  route and its own capability**: a `/p/` or `/d/` token never serves here, and a
  `shareFile` token never serves there. Headers: `nosniff`, `CSP: sandbox`,
  `no-referrer` (the token is in the URL), `no-store`, and `content-disposition` —
  `inline` when **no-download** is set. ⚠ **No-download is a request, not a lock**:
  anything a browser can show, a person can save. The dialog must say so (§63.9).
- **No CORS on `/s/`**, `/p/`'s reasoning: a reader NAVIGATES there; a permissive
  origin would let any page harvest the bytes behind a link somebody was sent.
- **"A count of who opened it"**: the server counts successful opens. It cannot say
  WHO — a bearer link is whoever holds it — and the UI must not imply otherwise.
- `GET /planrooms/:id/shares`, `POST /planrooms/:id/shares/revoke { id }` (manage).
  Deleting a file or the Plan Room deletes its links.

---

## 8. ⚠⚠ OPEN — the Record seam

**The owner's decision (2026-09-23): build the Plan Room's servers side now, and record
this seam as an open question rather than resolve it.**
✅ **Q-R1 DECIDED the same day (owner): Record KEEPS ITS OWN COPIES of the bytes it
issues. The Plan Room and Record are fully independent** — Record never names a Plan Room
version, so the Plan Room's version identity is NOT a coupling Record depends on, and
retention here can never break a Record entry. That also settles **Q-R2** (nothing to
guard: no Record reference crosses the boundary). Q-R3–Q-R6 remain open; they matter
only if Record ever drives Huddles or shares a deployment.

### 8.1 What is known

- Document control is handled by **Amalgative Record** (a separate product
  repository); statements about Record here describe the shared architectural
  boundary rather than a local checkout.
- The ownership line both specs draw (`spec.md` §64.7):
  **Record** — which revision is current, who approved it, what it supersedes,
  issued-for status, transmittals, controlled copies, review cycles and dispositions.
  **The collaboration server (the Plan Room)** — the bytes, their versions, their
  durability, who may fetch them. **Redline** — viewing, marking up, comparing.
- A separate DMS product was **rejected** on 2026-07-28 — the family already had a
  document register. The Plan Room exists on the condition that it is not one.

### 8.2 Where Plan Room concepts may overlap Record's document control

| Plan Room concept | Why it looks like document control | How it was kept thin |
|---|---|---|
| **Versions** | "The current drawing" is what a register answers | A version is *"the bytes changed and here is who changed them"* — number, author, time, free-text note, hash. **No code, no status, no approver, no "supersedes" beyond order.** Never called a revision. |
| **Check-out / check-in** | Records disciplines use check-out to control who may issue | It is a **concurrency lock on bytes**, not an approval gate: checking in publishes nothing to anyone outside the Plan Room and carries no status. |
| **Folders** | Sequence §10.5 said *"there is no folder tree"* | Folders are **storage layout**, not classification: no metadata, no per-folder permissions, no required structure. Q-B1 of `HUDDLE.md`, still open. |
| **Markup sets from a Huddle** | A consolidated review is a review-cycle output (§10.8 step 3) | A markup set is **the markups, pinned to the bytes reviewed** — no disposition, no *Approved* / *Revise and Resubmit*, no reply to a submitter. |
| **Share links** | A transmittal sends a controlled copy to a named party | A share link is a **bearer URL to one version** — no transmittal record, no acknowledgement, no distribution matrix. |
| **Retention** | Records retention schedules are a records-management duty | Only *"delete old bytes after N days"*, default off. No schedules by class, no disposition review. **Legal hold (0.7.6) is the closest thing to records management here** and is the first place the seam will be tested. |
| **Title-block text** (0.7.7, not built) | A sheet's revision letter is Record's vocabulary | When built, stored as **text that was read**, never as a controlled revision (§64.10). |

### 8.3 Questions for the owner

1. ✅ **Q-R1 — DECIDED 2026-09-23: Record keeps its own bytes** (see the top of §8). The
   question as it was asked, kept for the reasoning:
   **Does Record POINT AT Plan Room versions, or keep its own bytes?**
   The seam as drawn says Record owns *which* revision is current and the Plan Room owns
   *the bytes*. That only works if a Record revision can name `planroom:<id>/<fileId>@<n>`
   — which makes the Plan Room's version identity a **coupling Record depends on** (and
   version removal by retention a way to break a Record entry). Or Record stores its own
   copies, and there are two stores of drawings. Which?
2. ✅ **Q-R2 — moot under Q-R1's answer**: no Record reference crosses the boundary, so
   the Plan Room needs no hold for Record. (Asked:) **Who may remove a version Record has issued?** If Q-R1 is "point at", a
   version Record references must be held like a markup set holds one. The Plan Room
   cannot know about Record references today — nothing crosses that boundary.
3. **Q-R3 — Is a Huddle the mechanism of a Record review cycle** (`HUDDLE.md` Q-B4
   recommendation (a))? If yes, Record starts Huddles and reads finished markup sets —
   through which API, as which identity, on whose server?
4. **Q-R4 — Is Record even deployed where the Plan Room is?** The Plan Room lives on a
   self-hosted server the firm chose. If Record is a cloud product, the seam is a
   network boundary between two deployments, not a module boundary.
5. **Q-R5 — Folders vs a register.** If Record's register classifies documents by
   columns, do Plan Room folders become a *view* of it, or stay independent layout?
   (`HUDDLE.md` Q-B1 recommended "folders as storage, stated as not-a-register".)
6. **Q-R6 — Where is Record's spec to be read from?** Until a checkout exists on the
   host that builds the Plan Room, §64.7 is the only statement of the boundary, and no
   drift test can hold it.

### 8.4 Other open questions (Plan Room, not the seam)

- **Q-P1 — Folders** (`HUDDLE.md` Q-B1): built as storage paths. Confirm.
- **Q-P2 — Who may add files and share links?** Built as **Manage** (Huddle's
  `addDocument` rule). Markup members can check files out and in but not add new ones.
- **Q-P3 — May the host break a lock that is not yet stale?** Built: yes, with the
  warning (`VERSIONING.md` §5, settled). §64.3's text could be read as "only once stale".
- **Q-P4 — Retention's clock**: from when a version was superseded (built) or from when it
  was made (the literal reading)?
- **Q-P5 — Email for Plan Rooms**: nothing is mailed in P1 — no invites, no share links,
  no verification codes; the host copies the code and the URLs. Reuse Huddle's mail and
  verification when? (Every Plan Room name is unverified until then.)
- **Q-P6 — One host list for Huddles and Plan Rooms** (built), or separate lists?
- **Q-P7 — A live `planroomState` frame** (file list and check-outs pushed to connected
  clients) — an additive envelope change, coupling (4), servers first. Not built.
- **Q-P8 — Tombstones in Plan Room rooms are kept forever** (built, Huddle's §C3 rule),
  because an offline week must not resurrect a deleted markup. The cost is a store that
  grows with every deletion for the life of the Plan Room. Acceptable?

---

## 9. Build order, and what was built

Each step: `npm test` + `npm run typecheck` green, over real HTTP and real WebSockets.

1. **This document.**
2. **`planroom.ts`** — schemas, enumerations, the actions table, `PLANROOM_SCHEMA_VERSION`.
3. **Storage** — the tables in §2.1 for SQLite and memory; the ONE reference count;
   the purge. Gate: a blob a Plan Room version names survives purging the Huddle that
   shared it (mutation-proved).
4. **Create / join / files / folders / versions / download**, and the authorizer branch.
   Gate: a Plan Room room refuses the server join code; a ticket for one Plan Room is
   refused by another's rooms and by Huddle routes.
5. **Check-out / check-in / undo / break, both lock modes, live.** Gate: a non-holder's
   op on a LIVE connection is refused naming the holder in `document` mode and accepted
   in `drawing` mode; a check-in by a non-holder is refused.
6. **Share links** at `/s/`. Gate: token shown once and hashed; scrypt password; a
   `/d/` or `/p/` token is refused at `/s/` and vice versa; revoked/expired answer as
   unknown.
7. **Retention** sweep. Gate: current, linked, marked-up and reviewed versions survive;
   a shared blob survives.
8. **Start a Huddle from Plan Room files; a finished round flows back as markup sets.**
   Gate: the Huddle's documents are the versions' bytes (no upload); finishing attaches
   a markup set to the reviewed version and **makes no new version**.

What the Redline client must do (none of it is server work): §10.

### 9.1 As built on `next/planroom` (2026-09-23) — where it differs from the text above

All eight steps landed, each its own commit, each gated. Differences from the design:

- ⚠ **Breaking a lock is `{ confirm: true, holder }`, not `{ confirm }`.** Between the 409
  preview and the confirm the lock can change hands; a bare confirm would break a lock the
  host never saw. The store releases only if the named holder still holds it
  (`BreakCheckoutRequestSchema` gained `holder`; unreleased, so still 1.0.0).
- ⚠ **Starting a Huddle from a Plan Room needs a HOST CODE, never the admin token.** That
  route's `Authorization` header is the Plan Room ticket, so the admin token cannot ride
  with it. An admin who wants to start one issues themselves a personal host code.
- **A version retention removed answers `410 removed-by-retention`** with the date on
  download, and its history row stays with `removedAt`.
- **Markup sets attach at FINISHED through a callback** the Huddle service calls
  (`onFinished`) — it never imports the Plan Room, and its failure never fails a finish;
  `POST …/markup-sets/attach` retries, idempotently per (Huddle, round, document). A
  document reviewed with nothing on it gets an honest "0 markups" set.
- **The share password lives on `planroom_shares`, which is ALSO the retention pin**, with
  the link's expiry copied in at mint and `revokedAt` written after the link's own
  revocation — so the pin never outlives nothing and never dies before the link.
- **The `planroomState` frame, email, and verification are NOT built** (Q-P5, Q-P7).
- **Mutants that survived, recorded rather than chased:** retention's "not the current
  version" check is doubled by construction (the current version is never superseded);
  the Plan Room ticket's derived key is doubled by its `kind` tag end to end, so
  `planroomTicket.test.ts` tests each layer alone; `/s/`'s capability check is tripled
  (target grammar, share row), so it is tested alone against the service.

---

## 10. What the server cannot do alone — the Redline half

- **The panel**: browse the tree, open/download (use the `ETag`; compare a local copy's
  hash before downloading), history newest-first with a superseded version unmistakable.
- **Check-out UX**: take the file offline, keep it, check the new bytes in with a note;
  show *"Checked out by … since …"* everywhere the file appears and on every refusal;
  the break-lock dialog with the warning the 409 carries.
- **The markup room**: Redline already syncs a doc room; it must render the `roomState`
  frame and the named `document_locked` refusal as disabled tools with the holder's
  name, and — under a whole-document lock — **flush the holder's offline markups to the
  room before checking in** (the server accepts the holder's ops while the lock is held;
  it has no other way to receive them).
- **Compare and slip-sheet on check-in** (§64.8–§64.9, 0.7.5) — client-side by design.
- **Start a Huddle** dialog and, when it finishes, showing the markup set beside the
  version (*"reviewed at v3; current is v5"*).
- **Share dialog** — expiry, password, no-download **with the sentence that no-download
  is a request, not a lock**; show the URL once.
- **§63.9's honesty**: every name in a Plan Room is unverified on self-hosted.
- **Where it is**: show `storedAt`.
- **Search, title blocks, provenance, legal hold** — later phases (§64.10–§64.14).
