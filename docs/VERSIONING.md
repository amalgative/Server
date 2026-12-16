# Project Versioning — Revisions, Check-out & Diff

> **Scope.** The multi-user version control for **project** rooms, called
> *"self-hosted projects (Git-like commit/diff version control)"* in the editor's
> `Feature_list.md:183` and *"Git-like version control"* in `ROADMAP.md:843`.
> Nothing here is built yet — this is the design.
>
> **Not to be confused with** the editor's **local** `.amed` version control
> (`amalgative_editor/spec_hard.md` §H2): single user, offline, one document,
> never pushed. This document is the *shared, multi-user, whole-project* layer.
> They share an object model (§4) and nothing else.
>
> **Status:** design only. The live-sync half of collaboration is built and
> tested (37 tests); versioning is greenfield **on top of it**, not a rewrite of
> it.

---

## 1. What "Git-like" should and shouldn't mean here

`Feature_list.md` says **"commit/diff version control"** — and commit and diff
are exactly right. The word *Git-like* is a similitude for that, and it's worth
being explicit about which half of Git we're borrowing, because taking the wrong
half would be months of work that AEC users would never use.

**Borrow — the object model.** Content-addressed immutable objects, a commit
pointing at a tree, cheap history because unchanged content is stored once. This
is the good idea in Git and it maps perfectly onto markups.

**Do not borrow — branches and merge.** Three reasons, in descending order of
weight:

1. **The merge problem is already solved, one layer down.** Git's hard problem
   is reconciling divergent edits to line-based text. Markups aren't lines —
   they're a keyed set, and `sync-core`'s LWW register (Lamport-stamped, author
   tie-break, tombstoned deletes) already resolves concurrent edits
   deterministically and is tested. A branch-merge would be a *second*,
   disagreeing conflict resolver over the same data.
2. **Nobody in AEC wants a branch of a drawing set.** The domain has exactly one
   current state plus a series of **issued revisions** — Rev A, Rev B, Issued
   for Construction. "What was issued on 12 March, and what changed since" is
   the whole question. A long-lived divergent branch of a sheet is a
   coordination failure, not a feature.
3. **The incumbent doesn't do it either.** Bluebeam Studio Projects — the thing
   this replaces — uses **check-out / check-in + revisions**, no branching
   (`Feature_list.md:188` describes it that way, and `ROADMAP.md` §❌ already
   decided to build the equivalent rather than integrate).

**So the primitives are:** immutable whole-project **revisions**, per-document
**check-out** locks, and **diff** between any two revisions. Merge is not one of
them, and §9 records that as a deliberate gap rather than an oversight.

⚠ **This is a deviation from how the roadmap line reads at a glance**, so it is
stated here rather than quietly implemented. If branching is genuinely wanted,
it is a different and much larger project and should be decided explicitly.

---

## 2. What already exists to build on

Everything below is shipped and tested — versioning adds to it, replaces none of it.

| Piece | Where | What versioning uses it for |
|---|---|---|
| Room scopes `doc:<projectId>/<docId>` and `project:<projectId>` | `protocol/messages.ts:159` `parseRoomId` | The project room is where a revision lives; doc rooms are what it snapshots. **The scope split we need already exists.** |
| Monotonic room `clock`, one tick per accepted op | `sync-core/room.ts` | A revision is a **frozen clock value** — no new ordering mechanism needed. |
| Bounded op-log + `opsSince(roomId, since)` | `storage/store.ts` | Audit trail and delta replay. |
| `RoomSnapshot` (`markups[docId]`, `layers`, `pages`, `clock`) | `protocol/messages.ts:98` | The exact shape a revision materializes. |
| `putBlob` / `getBlob` | `storage/store.ts` | Content-addressed object storage — S3 in cloud, a `blobs` table in SQLite. **Already there.** |
| Members + roles (owner/editor/commenter/viewer) | `storage/sqlite.ts` members table | Who may check out, check in, and issue a revision. |
| Per-tenant storage quota + metering | `licensing` `PLANS`, `quotaStatus` | Revisions consume storage; the meter already exists. |
| `SCHEMA_VERSION` / `SCHEMA_MAJOR` | `protocol/markup.ts:24` | Stamped on every revision — see §4.3. |

**The honest summary: versioning is mostly new tables and two new message
types.** The engine, the transport, the auth and the storage abstraction are done.

---

## 3. The object model

Three objects. Content-addressed, immutable, deduplicated.

```
blob      SHA-256 of a markup's canonical JSON  →  the JSON
tree      per-document: { markupId → blobHash }  +  layers, pages
revision  whole-project: { docId → treeHash }  +  metadata
```

```sql
-- self-hosted: SQLite, alongside the existing rooms/oplog/blobs/members tables
CREATE TABLE IF NOT EXISTS objects (          -- blobs AND trees, one space
  hash TEXT PRIMARY KEY,                      -- sha256(canonical json)
  kind TEXT NOT NULL,                         -- 'blob' | 'tree'
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revisions (
  id             TEXT PRIMARY KEY,            -- sha256 of the canonical revision body
  project_id     TEXT NOT NULL,
  parent_id      TEXT REFERENCES revisions(id),
  label          TEXT NOT NULL,               -- 'Rev C', 'Issued for Construction'
  message        TEXT NOT NULL,
  author         TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  room_clock     INTEGER NOT NULL,            -- the project room's clock when frozen
  schema_version TEXT NOT NULL,               -- protocol SCHEMA_VERSION at freeze time
  trees          TEXT NOT NULL                -- JSON: { docId: treeHash }
);

CREATE TABLE IF NOT EXISTS checkouts (
  project_id TEXT NOT NULL,
  doc_id     TEXT NOT NULL,
  holder     TEXT NOT NULL,                   -- member id
  taken_at   INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,                -- see §5 on stale locks
  PRIMARY KEY (project_id, doc_id)
);
```

Cloud maps the same model onto the existing infra: `objects` → **S3** (the key
*is* the hash, so writes are idempotent and dedup is free), `revisions` /
`checkouts` → **Postgres**. No new infrastructure.

### 3.1 Canonical JSON is load-bearing

A blob's identity is the SHA-256 of its canonical JSON — stable key order, fixed
float precision, no insignificant whitespace. ⚠ **Without it, re-serializing an
unchanged markup yields a different hash and deduplication silently stops
working** — the feature still appears correct while storage grows linearly with
revisions. One function, one test, in `packages/protocol` so **both repos use
the same implementation** (see §4).

### 3.2 Why revisions are project-scoped, not per-document

A revision means "this is what we issued". On a 21-sheet set that is a statement
about all 21 sheets at one instant — including the sheets that *didn't* change,
because "unchanged since Rev B" is itself information a revision must carry.
Per-document revisions cannot express it: you'd be left reconstructing a set
from 21 independent histories and hoping the timestamps line up.

Unchanged documents cost one repeated `treeHash` in the `trees` map — a few
bytes. The whole-set revision is nearly free precisely because of §3.

---

## 4. Shared object model with the editor's local VC

The editor's local `.amed` version control (`spec_hard.md` §H2) uses the **same
canonical JSON and the same SHA-256 blob addressing**. That is deliberate and it
buys three things:

1. **Publishing a local commit is a diff-upload.** The client offers its blob
   hashes, the server replies with the subset it lacks, the client uploads only
   those. On a set where one sheet changed, that is one sheet's markups over the
   wire, not the project.
2. **Pulling a revision is the same in reverse** — and blobs already present
   locally are not re-fetched.
3. **One hashing implementation, not two.** ⚠ It lives in
   `packages/protocol` and is **vendored into the editor the same way
   `markup.ts` already is** — the coupling `amalgative_editor/CLAUDE.md`
   documents. Two implementations that disagree by one byte would produce silent
   duplicate storage and a diff that reports every markup as modified.

### 4.1 The two systems stay distinct

| | Local `.amed` VC (§H2) | Project revisions (this doc) |
|---|---|---|
| Scope | One document | A whole project |
| Users | One | Many |
| Purpose | Personal restore points | Issued revisions of record |
| Lives in | The `.amed` file | The server |
| Pushed? | **Never automatically** | Is the shared record |

A local commit is *not* a revision. Publishing is an explicit act, and the
`revision.create` message is how it happens.

### 4.2 The base PDF, not just the markups

A revision that captures markups but not the sheet they sit on is worthless the
first time someone slip-sheets. Each tree records the **`pdfHash`** of its
document's source PDF, and the PDF bytes are a blob like any other (`putBlob`
already exists; S3 already stores them). Restoring a revision restores both.

⚠ This is the same trap as `spec_hard.md` §H2.3's `pdf_hash` column, one level
up: without it, a restore silently places markups over a *different drawing*.

### 4.3 Schema version per revision

`schema_version` is stamped from `protocol/markup.ts` at freeze time. An old
revision's blobs run through the migration chain on read; a revision written by
a **newer** `SCHEMA_MAJOR` than the server refuses rather than dropping fields.
This is the same rule `hello` already enforces for live connections
(`schema_mismatch`) — extended to stored history, where it matters more because
the data outlives the deploy.

---

## 5. Check-out / check-in

**What it's for.** Live LWW handles *synchronous* editing: two people in a room,
edits interleave, per-markup LWW resolves them. Check-out handles the
*asynchronous* case: someone takes a sheet away, marks it up over two days, and
brings it back. Under bare LWW, whichever edit lands second silently wins and
the other person's afternoon disappears. A lock is the honest answer.

**Model.** A check-out is a **lock on one document within a project**, held by a
member, with an expiry.

| Action | Effect |
|---|---|
| `checkout.take` | Claims `(projectId, docId)`. Fails with `checked_out` naming the current holder if taken. |
| `checkout.release` | Releases without publishing (abandon). |
| `checkin` | Publishes the holder's ops **and** releases the lock, atomically. |

While a document is checked out:
- **The holder's ops are accepted** in its doc room as normal.
- **Everyone else is read-only in that room** — the server rejects their ops
  with `checked_out`. This reuses the existing role write-gate; it is the same
  code path viewer/commenter already take.
- ⚠ **The rejection must name the holder.** "You can't edit this" without
  "because Sam has it checked out since Tuesday" generates a support message
  every time.

**Stale locks.** `expires_at` defaults to 7 days. An **owner can force-release**
any lock; expiry alone does not discard the holder's un-checked-in work — it
makes the lock *breakable*, and breaking it warns that unpublished work may be
lost. ⚠ A lock that silently evaporates and lets a second person edit is the
data-loss case this feature exists to prevent, so expiry must never auto-release
into a writable state without a human deciding.

**Deliberately not built: sub-document locks.** Locking a page or a layer sounds
finer-grained and useful. It isn't — a markup can be moved between pages and
layers, so the lock's subject can leave its own scope mid-edit. Document-level.

---

## 6. Diff

Because trees are `{ markupId → blobHash }`, a diff is a map comparison — no
geometry walk, no float tolerance question:

```ts
export interface DocDiff {
  added:    string[];                                  // in B, not A
  deleted:  string[];                                  // in A, not B
  modified: { id: string; from: string; to: string }[]; // hash inequality
}
export interface RevisionDiff {
  docs: Record<string, DocDiff>;
  docsAdded: string[];    // documents added to the project between revisions
  docsRemoved: string[];
  unchanged: string[];    // ← the "no change since Rev B" answer §3.2 exists for
}
```

`unchanged` is not padding: on an issued set, *which sheets did not change* is
the first thing a reviewer asks, and it falls out of comparing `treeHash`
without reading a single blob.

**Rendering is the editor's job, not the server's.** The client already has
compare/auto-cloud machinery and the green/red/orange visual-diff convention
from §H2.4. The server returns the id sets; nothing here re-implements a
renderer.

---

## 7. Protocol additions

New message types in `packages/protocol/src/messages.ts`, on the **project**
room scope. All Zod-validated like everything else on the wire.

```
client → server                          server → client
  revision.create  {label, message}        revision.created  {revision}
  revision.list    {limit?, before?}       revision.list     {revisions[]}
  revision.diff    {from, to}              revision.diff     {RevisionDiff}
  revision.restore {id, docIds?}           revision.restored {revision, docIds}
  objects.have     {hashes[]}              objects.missing   {hashes[]}   ← diff-upload
  objects.put      {hash, kind, body}      objects.ok        {hash}
  checkout.take    {docId}                 checkout.state    {docId, holder, expiresAt}
  checkout.release {docId}
  checkin          {docId, message}
```

New `ERROR_CODES` entries alongside the existing set: `checked_out`,
`revision_conflict`, `object_missing`, `schema_too_new`.

⚠ **`revision.restore` is a new set of ops, not a rollback.** It applies the
old state as fresh Lamport-stamped ops through the normal LWW path, so history
is append-only and any live participants converge the same way they do for any
other edit. Rewinding the room clock would desynchronise every connected client
and is not an option.

⚠ **`objects.put` bodies must be size-capped and rate-limited** like every other
message — `ws-host` already enforces max message size and a token bucket, and
blob upload must go through the same gate rather than around it. An unbounded
object-upload endpoint is the obvious way to turn a collaboration server into
free storage.

---

## 8. Permissions, quota, retention

**Who can do what** — extending the existing four roles:

| | viewer | commenter | editor | owner |
|---|:--:|:--:|:--:|:--:|
| Read revisions / diff | ✅ | ✅ | ✅ | ✅ |
| Check out / check in | ❌ | ❌ | ✅ | ✅ |
| Force-release a lock | ❌ | ❌ | ❌ | ✅ |
| **Create a revision** | ❌ | ❌ | ❌ | ✅ |
| Restore a revision | ❌ | ❌ | ❌ | ✅ |

**Settled 2026-07-27: owner-only by default, with a per-project
`allowEditorRevisions` toggle.** Issuing a revision is a formal act on a record
of construction — if any editor can mint "Rev D", the label stops meaning
anything. But owner-only bottlenecks a busy project on one person, so the escape
hatch ships rather than being left as a future request.

```ts
export interface ProjectSettings {
  /** When true, `editor` may also create revisions. Default false. */
  allowEditorRevisions: boolean;
}
```

⚠ **The toggle is a permission surface, so it carries permission-surface
obligations**: only an owner may change it; the change is recorded in the
project's audit trail with who and when; and **every revision stores its
`author` regardless** — so "who issued this, and were they entitled to at the
time" is answerable retrospectively even after the toggle is flipped back. A
setting that silently widens who can sign off a construction record, with no
trace, would be worse than either fixed policy.

**Quota.** Revisions consume storage, which `licensing`'s `PLANS` /
`quotaStatus` already meters per tenant. Dedup makes marginal revisions cheap —
the *first* revision of a project costs a full copy, subsequent ones cost the
delta. ⚠ **The PDF blobs dominate**, not the markups: a 59 MB drawing set
slip-sheeted five times is 300 MB of blobs against a few MB of markup JSON. The
storage nudge must count blobs, not revisions.

**Retention.** Revisions are a record and are **not** garbage-collected by
default. Objects unreachable from any revision *are* — a mark-and-sweep over
`trees` → `objects`, run on a schedule. ⚠ Sweep must be transactional against
in-flight `objects.put`: a blob uploaded but not yet referenced by a committed
revision looks unreachable and would be collected out from under the commit.
Grace period, or upload-then-commit in one transaction.

---

## 9. Deliberate gaps

Stated, not silently omitted:

- **No branching and no merge** (§1). Linear per project, labelled revisions.
- **No sub-document locks** (§5) — the lock's subject could leave its own scope.
- **No cherry-pick, rebase, or revert-a-single-markup-across-revisions.** Restore
  is whole-document or whole-project.
- **No cross-project history.** A revision belongs to one project.
- **The server does not render diffs** (§6) — it returns id sets; the editor draws.
- **Revision creation is owner-only** (§8), with the trade-off recorded.

---

## 10. Build order & verification gate

Each step ships something usable and is testable with the repo's existing
harness — `node --test` over real WebSockets with injected fake infra, no Docker.

1. **Canonical JSON + hashing** in `packages/protocol`. Pure, heavily tested.
   Vendor into the editor in the same commit-pair as `markup.ts`.
2. **Object store** — `objects` table / S3 keys, `objects.have` / `objects.put`.
   Gate: uploading the same markup twice writes **one** row.
3. **Revisions** — create, list, diff. Gate: three revisions of a 3-document
   project with one markup edited between each → `objects` grows by **1 per
   revision, not by the markup count**; diff reports exactly 1 modified,
   0 added/deleted, and **2 documents in `unchanged`**.
4. **Check-out / check-in.** Gate: a second member's op in a checked-out doc
   room is rejected with `checked_out` **naming the holder**; check-in publishes
   and releases atomically; an owner can force-release.
5. **Restore.** Gate: restore of revision 1 into a room with a live connected
   client converges that client to revision 1's state **without a reconnect**
   (proving §7's append-only rule).
6. **Sweep.** Gate: an object referenced by no revision is collected; an object
   uploaded 1 s before a commit is **not**.

**Cross-repo rule** (`amalgative_editor/CLAUDE.md`): a `packages/protocol`
change that touches the invariant markup fields requires a `SCHEMA_VERSION`
bump, and the editor-side vendored copy is a **separate commit in a separate
repo**. Never one commit.

---

## 11. Decisions — settled 2026-07-27

All four previously-open items are now decided. Recorded so they are not
re-litigated.

| # | Decision | Settled as |
|---|---|---|
| 1 | Revision creation rights | **Owner-only, plus a per-project `allowEditorRevisions` toggle** (§8) |
| 2 | Retention | **Keep every revision forever; sweep only unreachable objects** (§8) |
| 3 | Web viewer serves revisions | **Not in v1** — see below |
| 4 | Local commits → revisions | **Yes, via an explicit publish action** — see below |

**3 — the web viewer does not serve revisions in v1.** A shareable read-only
"view Rev C" link is a genuinely strong AEC pitch (send the client a URL, not a
60 MB email) and it will probably happen. It is out of v1 because it would make
the revision read API a **two-consumer surface before it has stabilised**, and
the viewer is already its own unfinished P6 project — coupling two unfinished
things is how both slip.

⚠ **Design discipline this imposes now, at no cost:** keep the read endpoints
(`revision.list`, `revision.diff`, object fetch) **viewer-shaped** — stable
public ids, no assumption that the caller holds a member session, no response
field that only makes sense to a desktop client. That is free today and avoids a
rewrite when the viewer arrives.

**4 — local `.amed` commits publish via an explicit action.** The editor offers
*"Publish as revision…"* (`version.publish` in `spec_hard.md` §H2.6). Because
both sides share §4's canonical JSON and SHA-256 addressing, it is a
**diff-upload**, not a re-upload.

⚠ **Explicit, never automatic.** Auto-publishing every local commit would bury
the four revisions anyone cares about under hundreds of personal checkpoints —
the same reason local auto-commit defaults off. And publishing is **one-way**:
pulling a project revision back down into a local `.amed` is a separate feature
that is not specced in either document.

---

## 12. Still open (not blocking)

- **Billing provider** — deferred by the owner; `licensing` stays
  provider-agnostic behind the existing webhook seam, so nothing here is blocked.
- **Pricing shape** — stays the flat **$50 one-time + $10/seat/mo hosted** the
  README already documents. The Sublime-style personal/business split in
  `Licence_ideas.md` is **not** adopted.
