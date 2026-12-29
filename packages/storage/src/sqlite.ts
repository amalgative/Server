/**
 * SQLite RoomStore — the self-hosted default. Uses Node's built-in `node:sqlite`
 * (no native module to compile). On-disk, durable, single-file per server.
 *
 * Schema mirrors the editor's `.amed` sidecar (SQLite storing markups-as-JSON +
 * an embedded source PDF — see amalgative_editor_2/src/ipc/commands.ts): the
 * `rooms.snapshot` column is the same per-doc markups/layers JSON, so a hosted
 * project exports cleanly back to a local `.amed`. `blobs` holds the source PDFs
 * (the editor's `amed_embed_pdf`).
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { DiskBlobStore, type BlobMeta, type BlobStore } from "./blobs.ts";
import {
  WorkspacePermissionsSchema,
  PublishedLinkSchema,
  PublishedArtifactSchema,
  HistoryEntrySchema,
  DraftCheckpointSchema,
  DraftLogEntrySchema,
  DraftSnapshotSchema,
  type DraftCheckpoint,
  type DraftLogEntry,
  type DraftSnapshot,
  type DraftSpaceInviteRole,
  type DraftSpaceMode,
  type DraftSpaceState,
  type MarkupOp,
  type RoomSnapshot,
  type Role,
  type WorkspacePermissions,
  type PublishedLink,
  type PublishedArtifact,
  type HistoryEntry,
  type ChatMessage,
  isWithinFolder,
  parentFolder,
  parseRoomId,
  planroomControlRoom,
  planroomFileRoom,
  planroomLinkPrefix,
} from "@amalgative/protocol";
import type { DraftStore, RoomStore } from "./store.ts";
import { CHAT_PAGE_MAX, type ChatStore } from "./chat.ts";
import {
  huddleBlobPrefix,
  huddleControlRoom,
  huddleLinkPrefix,
  isDueForPurge,
  purgeEventOf,
  tombstoneOf,
  type PurgeOptions,
  type AddDocumentResult,
  type DocumentPatch,
  type PatchDocumentResult,
  pdfBlobKey,
  type HuddleDocumentRecord,
  type HuddleEventRecord,
  type HuddleHostRecord,
  type HuddleInviteRecord,
  type HuddleRecord,
  type HuddleRoundRecord,
  type HuddleStore,
  type HuddleVerificationRecord,
  type HuddleDeviceTokenRecord,
} from "./huddles.ts";
import {
  markupSetBlobKey,
  nameKey,
  planroomBlobPrefix,
  planroomTombstoneOf,
  retentionVictims,
  shareIsLive,
  type AddFileResult,
  type CheckinResult,
  type CheckoutRecord,
  type CheckoutResult,
  type DeleteFileResult,
  type FolderResult,
  type MarkupSetResult,
  type NewFile,
  type NewVersion,
  type PatchFileResult,
  type PinResult,
  type PlanroomEventRecord,
  type PlanroomFileRecord,
  type PlanroomInviteRecord,
  type PlanroomMarkupSetRecord,
  type PlanroomRecord,
  type PlanroomReviewRecord,
  type PlanroomShareRecord,
  type PlanroomStore,
  type PlanroomVersionRecord,
  type ReleaseResult,
} from "./planrooms.ts";
import type { PermissionStore } from "./permissions.ts";
import { artifactIsIntact, type PublishedArtifactStore, type PublishedLinkStore } from "./publishedLinks.ts";
import { DEFAULT_HISTORY_PAGE, type SheetHistoryStore } from "./sheetHistory.ts";

/** Durable admin & collaboration audit log row. */
export interface AuditEntry {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

/** Configured outbound HMAC-SHA256 event webhook (`secret` omitted at HTTP list routes). */
export interface WebhookRecord {
  id: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  createdAt: number;
  lastDeliveryAt: number | null;
  lastStatus: number | null;
  lastError: string | null;
}

/** Persisted auth challenge (email magic-link / OTP). Secrets are stored hashed only. */
export interface AuthChallengeRow {
  id: string;
  email: string;
  codeHash: string;
  magicHash: string;
  createdAt: number;
  expiresAt: number;
  attemptsLeft: number;
  consumedAt: number | null;
}

/** Persisted signed-in session token metadata (`token_hash` is never returned by HTTP admin routes). */
export interface AuthSessionRow {
  id: string;
  identity: string;
  name: string;
  provider: "email" | "oidc";
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  lastSeen: number;
  revokedAt: number | null;
}

/** A self-hosted server member (identity + role), persisted alongside rooms. */
export interface MemberRecord {
  id: string; // stable identity (e.g. email)
  role: Role;
  addedAt: number;
}

/** Persisted per-service enable/disable override configured from /admin. */
export interface ServiceToggleRecord {
  key: string;
  enabled: boolean;
  updatedAt: number;
  updatedBy: string;
}

/** Input event envelope stored in append-only `record_events`. */
export interface RecordEventRowInput {
  id: string;
  device: string;
  clock: number;
  wallClock: string;
  eventJson: string;
}

/** Stored metadata for an uploaded Amalgative Record document/photo blob. */
export interface RecordBlobMeta {
  workspace: string;
  id: string;
  blobKey: string;
  contentType: string;
  hint: string;
  sizeBytes: number;
  sha256: string;
  createdAt: number;
}

/** Per-workspace summary exposed in `/admin/record-workspaces` and diagnostics. */
export interface RecordWorkspaceSummary {
  workspace: string;
  eventCount: number;
  lastSeq: number;
  lastSyncedAt: number | null;
  blobCount: number;
  blobBytes: number;
}

/** Scoped, expiring, revocable external portal link (`Amalgative Record/src/portal/link.ts`). */
export interface RecordPortalLinkRecord {
  id: string;
  workspace: string;
  job: string;
  binding: string;
  tokenHash: string;
  expires: string; // ISO YYYY-MM-DD (inclusive of last day)
  revoked: string | null; // ISO YYYY-MM-DD or null
  created: string; // ISO YYYY-MM-DD
  openCount: number;
  lastOpenedAt: number | null;
}

export interface DraftSpaceRecord {
  id: string;
  title: string;
  host: string;
  hostKeyHash: string;
  mode: DraftSpaceMode;
  openRole: "view" | "edit";
  codeHash: string;
  codeLookup: string;
  passwordHash?: string;
  state: DraftSpaceState;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number;
}

export interface DraftSpaceInviteRecord {
  spaceId: string;
  email: string;
  role: DraftSpaceInviteRole;
  invitedAt: number;
}

export interface DraftSpaceDrawingRecord {
  spaceId: string;
  drawingId: string;
  name: string;
  roomId: string;
  createdBy: string;
  createdAt: number;
}

export interface DraftSpaceAssetRecord {
  spaceId: string;
  assetId: string;
  name: string;
  contentType: string;
  sha256: string;
  bytes: number;
  uploadedBy: string;
  uploadedAt: number;
}

/** Persisted multi-signer envelope row (Redline 0.9.23+ SignatureRequestEnvelope). */
export interface SignRequestRow {
  id: string;
  ownerKeyHash: string;
  envelopeJson: string;
  metaJson?: string;
  status: string;
  createdAt: number;
  updatedAt: number;
}

/** Persisted self-hosted 24/7 mail auto-reply rule (encrypted IMAP/SMTP passwords). */
export interface MailAutoReplyRuleRecord {
  ownerId: string;
  email: string;
  displayName: string;
  enabled: boolean;
  enabledAt: number;
  startUtc: number | null;
  endUtc: number | null;
  subject: string;
  body: string;
  cooldownDays: number;
  contactsOnly: boolean;
  allowedContacts: string[];
  imapHost: string;
  imapPort: number;
  imapTls: "implicit" | "starttls";
  imapUser: string;
  imapPassEnc: string | null;
  smtpHost: string;
  smtpPort: number;
  smtpTls: "implicit" | "starttls";
  smtpUser: string;
  smtpPassEnc: string | null;
  lastPollAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

export class SqliteStore
  implements RoomStore, DraftStore, PermissionStore, PublishedLinkStore, PublishedArtifactStore, SheetHistoryStore, HuddleStore, PlanroomStore, ChatStore
{
  private readonly db: DatabaseSync;
  private readonly diskBlobs: DiskBlobStore | null;

  constructor(path: string, opts?: { blobDir?: string }) {
    this.db = new DatabaseSync(path);
    const blobDir = opts?.blobDir?.trim();
    this.diskBlobs = blobDir ? new DiskBlobStore(blobDir) : null;
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        room_id    TEXT PRIMARY KEY,
        snapshot   TEXT NOT NULL,
        clock      INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oplog (
        room_id TEXT NOT NULL,
        clock   INTEGER NOT NULL,
        op      TEXT NOT NULL,
        PRIMARY KEY (room_id, clock)
      );
      CREATE TABLE IF NOT EXISTS blobs (
        key   TEXT PRIMARY KEY,
        bytes BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS blob_external (
        key    TEXT PRIMARY KEY,
        size   INTEGER NOT NULL,
        sha256 TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        id       TEXT PRIMARY KEY,
        role     TEXT NOT NULL,
        added_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workspace_permissions (
        workspace_id TEXT PRIMARY KEY,
        model        TEXT NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      /*
       * Published links (amalgative_manage §14.3) and the frozen export each one
       * serves. TWO tables rather than one: §14.3 lists every link with its access
       * count, and an artifact is megabytes — one table would make the listing pay
       * for the payload.
       *
       * WARNING: CREATE TABLE IF NOT EXISTS is the right migration HERE because
       * these are new TABLES. It would be the wrong one for a new COLUMN on an
       * existing table, where it silently does nothing and the ALTER is the
       * migration —
       * which is how D14's order key failed to reach any programme already on disk.
       */
      CREATE TABLE IF NOT EXISTS published_links (
        id           TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        link         TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS published_links_token ON published_links (token_hash);
      CREATE TABLE IF NOT EXISTS published_artifacts (
        link_id  TEXT PRIMARY KEY,
        meta     TEXT NOT NULL,
        bytes    BLOB NOT NULL
      );
      /*
       * §13.4's history (amalgative_manage D16), APPEND-ONLY.
       *
       * WARNING: this is NOT the oplog and must never be merged into it. The oplog
       * is DELETED up to the snapshot clock on every save because it is a catch-up
       * buffer; this is the authoritative record and is never pruned here.
       *
       * The entry id is derived by the room from (author, ts, entity), so it is
       * stable across restarts and INSERT OR IGNORE makes a replay a no-op.
       */
      CREATE TABLE IF NOT EXISTS sheet_history (
        id       TEXT PRIMARY KEY,
        room_id  TEXT NOT NULL,
        sheet_id TEXT NOT NULL,
        at       INTEGER NOT NULL,
        entry    TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sheet_history_room ON sheet_history (room_id, at);
      /*
       * Draft's version deltas (amalgative_draft spec.md §18), APPEND-ONLY.
       *
       * WARNING: like sheet_history, this is NOT the oplog and must never be merged
       * into it. The oplog is DELETED up to the snapshot clock on every save because
       * it is a catch-up buffer; these deltas ARE the drawing's version history, and
       * the drafter who wants one back on Thursday wants the one a buffer would have
       * dropped. Nothing in this file prunes this table, and nothing should.
       *
       * (room_id, branch, seq) is the primary key, so a replayed append is a no-op
       * under INSERT OR IGNORE and a branch's seq is unique by construction.
       */
      CREATE TABLE IF NOT EXISTS draft_log (
        room_id TEXT NOT NULL,
        branch  TEXT NOT NULL,
        seq     INTEGER NOT NULL,
        entry   TEXT NOT NULL,
        PRIMARY KEY (room_id, branch, seq)
      );
      /*
       * The branch registry and the id counter.
       *
       * WARNING: this is written on every LEASE, not at snapshot time, and that is
       * load-bearing. A counter that survived only in the eviction snapshot would
       * wind back after an ungraceful crash and re-hand ordinals a client is still
       * spending — two entities with one handle, which makes every §18.3 merge rule
       * meaningless. Cheap to write, catastrophic to lose.
       */
      CREATE TABLE IF NOT EXISTS draft_state (
        room_id TEXT PRIMARY KEY,
        state   TEXT NOT NULL
      );
      /*
       * ── Huddles (docs/HUDDLE.md §A2.1) ──────────────────────────────────────
       *
       * ⚠ Every secret column holds a HASH. The code, password, host key and a host's
       * personal code are hashed by the caller before they reach this file.
       * ⚠⚠ code_lookup is UNIQUE: it is how a join finds its Huddle in one probe, and
       * two Huddles answering the same code would admit a joiner to the wrong one.
       */
      CREATE TABLE IF NOT EXISTS huddles (
        id              TEXT PRIMARY KEY,
        title           TEXT NOT NULL,
        host            TEXT NOT NULL,
        host_key_hash   TEXT NOT NULL,
        mode            TEXT NOT NULL,
        open_role       TEXT NOT NULL,
        code_hash       TEXT NOT NULL,
        code_lookup     TEXT NOT NULL UNIQUE,
        password_hash   TEXT,
        state           TEXT NOT NULL,
        round           INTEGER NOT NULL,
        retention_days  INTEGER,
        purge_at        INTEGER,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        require_verification INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS huddle_documents (
        huddle_id  TEXT NOT NULL,
        doc_id     TEXT NOT NULL,
        name       TEXT NOT NULL,
        pdf_hash   TEXT NOT NULL,
        bytes      INTEGER NOT NULL,
        pages      INTEGER,
        status     TEXT NOT NULL,
        position   INTEGER NOT NULL,
        added_by   TEXT NOT NULL,
        added_at   INTEGER NOT NULL,
        PRIMARY KEY (huddle_id, doc_id)
      );
      /* ⚠ Indexed because the purge reference-counts every PDF a Huddle held. */
      CREATE INDEX IF NOT EXISTS huddle_documents_pdf ON huddle_documents (pdf_hash);
      CREATE TABLE IF NOT EXISTS huddle_invites (
        huddle_id   TEXT NOT NULL,
        email       TEXT NOT NULL,
        role        TEXT NOT NULL,
        invited_at  INTEGER NOT NULL,
        verified_at INTEGER,
        PRIMARY KEY (huddle_id, email)
      );
      CREATE TABLE IF NOT EXISTS huddle_rounds (
        huddle_id   TEXT NOT NULL,
        round       INTEGER NOT NULL,
        opened_at   INTEGER NOT NULL,
        finished_at INTEGER,
        finished_by TEXT,
        clocks      TEXT,
        artifacts   TEXT,
        PRIMARY KEY (huddle_id, round)
      );
      CREATE TABLE IF NOT EXISTS huddle_events (
        huddle_id TEXT NOT NULL,
        at        INTEGER NOT NULL,
        who       TEXT NOT NULL,
        what      TEXT NOT NULL,
        detail    TEXT
      );
      CREATE INDEX IF NOT EXISTS huddle_events_by_huddle ON huddle_events (huddle_id, at);
      /* Owner, 2026-09-23: the people the admin has added as allowed to create Huddles. */
      CREATE TABLE IF NOT EXISTS huddle_hosts (
        identity  TEXT PRIMARY KEY,
        code_hash TEXT NOT NULL,
        added_at  INTEGER NOT NULL,
        added_by  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS huddle_verifications (
        huddle_id  TEXT NOT NULL,
        email      TEXT NOT NULL,
        challenge  TEXT,
        sends      TEXT NOT NULL,
        PRIMARY KEY (huddle_id, email)
      );
      CREATE TABLE IF NOT EXISTS huddle_device_tokens (
        token_hash TEXT PRIMARY KEY,
        huddle_id  TEXT NOT NULL,
        email      TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS huddle_device_tokens_by_address ON huddle_device_tokens (huddle_id, email);
      /*
       * ── Plan Rooms (docs/PLANROOM.md §2.1) ─────────────────────────────────
       *
       * ⚠ Every secret column holds a HASH, made by the caller. ⚠ planroom_versions.pdf_hash
       * is indexed because it is HALF of the one blob reference count (with
       * huddle_documents.pdf_hash): both purges count here before they delete a PDF.
       */
      CREATE TABLE IF NOT EXISTS planrooms (
        id             TEXT PRIMARY KEY,
        title          TEXT NOT NULL,
        host           TEXT NOT NULL,
        host_key_hash  TEXT NOT NULL,
        mode           TEXT NOT NULL,
        open_role      TEXT NOT NULL,
        code_hash      TEXT NOT NULL,
        code_lookup    TEXT NOT NULL UNIQUE,
        password_hash  TEXT,
        state          TEXT NOT NULL,
        lock_mode      TEXT NOT NULL,
        retention_days INTEGER,
        stale_days     INTEGER NOT NULL,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL,
        deleted_at     INTEGER
      );
      CREATE TABLE IF NOT EXISTS planroom_folders (
        planroom_id TEXT NOT NULL,
        path        TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        created_by  TEXT NOT NULL,
        PRIMARY KEY (planroom_id, path)
      );
      CREATE TABLE IF NOT EXISTS planroom_files (
        planroom_id     TEXT NOT NULL,
        file_id         TEXT NOT NULL,
        folder          TEXT NOT NULL,
        name            TEXT NOT NULL,
        name_key        TEXT NOT NULL,
        position        INTEGER NOT NULL,
        current_version INTEGER NOT NULL,
        added_by        TEXT NOT NULL,
        added_at        INTEGER NOT NULL,
        checkout_holder TEXT,
        checkout_since  INTEGER,
        checkout_mode   TEXT,
        checkout_note   TEXT,
        PRIMARY KEY (planroom_id, file_id)
      );
      /* ⚠ Belt and braces: the code checks the name first; this refuses what it missed. */
      CREATE UNIQUE INDEX IF NOT EXISTS planroom_files_name ON planroom_files (planroom_id, folder, name_key);
      CREATE TABLE IF NOT EXISTS planroom_versions (
        planroom_id TEXT NOT NULL,
        file_id     TEXT NOT NULL,
        version     INTEGER NOT NULL,
        pdf_hash    TEXT NOT NULL,
        bytes       INTEGER NOT NULL,
        author      TEXT NOT NULL,
        at          INTEGER NOT NULL,
        note        TEXT,
        removed_at  INTEGER,
        PRIMARY KEY (planroom_id, file_id, version)
      );
      CREATE INDEX IF NOT EXISTS planroom_versions_pdf ON planroom_versions (pdf_hash);
      CREATE TABLE IF NOT EXISTS planroom_invites (
        planroom_id TEXT NOT NULL,
        email       TEXT NOT NULL,
        role        TEXT NOT NULL,
        invited_at  INTEGER NOT NULL,
        PRIMARY KEY (planroom_id, email)
      );
      CREATE TABLE IF NOT EXISTS planroom_events (
        planroom_id TEXT NOT NULL,
        at          INTEGER NOT NULL,
        who         TEXT NOT NULL,
        what        TEXT NOT NULL,
        detail      TEXT
      );
      CREATE INDEX IF NOT EXISTS planroom_events_by_room ON planroom_events (planroom_id, at);
      CREATE TABLE IF NOT EXISTS planroom_shares (
        link_id       TEXT PRIMARY KEY,
        planroom_id   TEXT NOT NULL,
        file_id       TEXT NOT NULL,
        version       INTEGER NOT NULL,
        password_hash TEXT,
        expires_at    INTEGER,
        revoked_at    INTEGER
      );
      CREATE TABLE IF NOT EXISTS planroom_reviews (
        planroom_id TEXT NOT NULL,
        file_id     TEXT NOT NULL,
        version     INTEGER NOT NULL,
        huddle_id   TEXT NOT NULL,
        doc_id      TEXT NOT NULL,
        at          INTEGER NOT NULL,
        by          TEXT NOT NULL,
        PRIMARY KEY (huddle_id, doc_id)
      );
      CREATE TABLE IF NOT EXISTS planroom_markup_sets (
        id          TEXT PRIMARY KEY,
        planroom_id TEXT NOT NULL,
        file_id     TEXT NOT NULL,
        version     INTEGER NOT NULL,
        name        TEXT NOT NULL,
        huddle_id   TEXT NOT NULL,
        round       INTEGER NOT NULL,
        doc_id      TEXT NOT NULL,
        markups     INTEGER NOT NULL,
        at          INTEGER NOT NULL,
        UNIQUE (huddle_id, round, doc_id)
      );
      CREATE TABLE IF NOT EXISTS room_chat (
        id          TEXT PRIMARY KEY,
        room_id     TEXT NOT NULL,
        sender      TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        body        TEXT NOT NULL,
        at          INTEGER NOT NULL,
        reply_to    TEXT,
        doc_id      TEXT,
        page        INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_room_chat_room_at ON room_chat (room_id, at);
      CREATE TABLE IF NOT EXISTS scoped_tokens (
        id           TEXT PRIMARY KEY,
        label        TEXT NOT NULL,
        scope        TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        token_hash   TEXT NOT NULL UNIQUE,
        created_at   INTEGER NOT NULL,
        created_by   TEXT NOT NULL,
        revoked_at   INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_scoped_tokens_workspace ON scoped_tokens (workspace_id, created_at);
      CREATE TABLE IF NOT EXISTS draft_checkpoints (
        room_id    TEXT NOT NULL,
        branch     TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        created_by TEXT NOT NULL,
        snapshot   TEXT NOT NULL,
        PRIMARY KEY (room_id, branch, seq)
      );
      CREATE TABLE IF NOT EXISTS draft_spaces (
        id            TEXT PRIMARY KEY,
        title         TEXT NOT NULL,
        host          TEXT NOT NULL,
        host_key_hash TEXT NOT NULL,
        mode          TEXT NOT NULL,
        open_role     TEXT NOT NULL,
        code_hash     TEXT NOT NULL,
        code_lookup   TEXT NOT NULL UNIQUE,
        password_hash TEXT,
        state         TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        deleted_at    INTEGER
      );
      CREATE TABLE IF NOT EXISTS draft_space_invites (
        space_id   TEXT NOT NULL,
        email      TEXT NOT NULL,
        role       TEXT NOT NULL,
        invited_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, email)
      );
      CREATE TABLE IF NOT EXISTS draft_space_drawings (
        space_id   TEXT NOT NULL,
        drawing_id TEXT NOT NULL,
        name       TEXT NOT NULL,
        room_id    TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, drawing_id)
      );
      CREATE TABLE IF NOT EXISTS draft_space_assets (
        space_id     TEXT NOT NULL,
        asset_id     TEXT NOT NULL,
        name         TEXT NOT NULL,
        content_type TEXT NOT NULL,
        sha256       TEXT NOT NULL,
        bytes        INTEGER NOT NULL,
        uploaded_by  TEXT NOT NULL,
        uploaded_at  INTEGER NOT NULL,
        PRIMARY KEY (space_id, asset_id)
      );
      CREATE INDEX IF NOT EXISTS idx_draft_assets_sha ON draft_space_assets (sha256);
      CREATE TABLE IF NOT EXISTS sign_requests (
        id              TEXT PRIMARY KEY,
        owner_key_hash  TEXT NOT NULL,
        envelope_json   TEXT NOT NULL,
        meta_json       TEXT NOT NULL DEFAULT '{}',
        status          TEXT NOT NULL,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sign_requests_updated ON sign_requests (updated_at DESC);
      CREATE TABLE IF NOT EXISTS auth_sessions (
        id         TEXT PRIMARY KEY,
        identity   TEXT NOT NULL,
        name       TEXT NOT NULL DEFAULT '',
        provider   TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen  INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS auth_sessions_identity ON auth_sessions (identity);
      CREATE TABLE IF NOT EXISTS auth_challenges (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL,
        code_hash     TEXT NOT NULL,
        magic_hash    TEXT NOT NULL UNIQUE,
        created_at    INTEGER NOT NULL,
        expires_at    INTEGER NOT NULL,
        attempts_left INTEGER NOT NULL,
        consumed_at   INTEGER
      );
      CREATE INDEX IF NOT EXISTS auth_challenges_email ON auth_challenges (email, created_at);
      CREATE TABLE IF NOT EXISTS audit_log (
        id     INTEGER PRIMARY KEY AUTOINCREMENT,
        at     INTEGER NOT NULL,
        actor  TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log (at DESC);
      CREATE TABLE IF NOT EXISTS webhooks (
        id               TEXT PRIMARY KEY,
        url              TEXT NOT NULL,
        secret           TEXT NOT NULL,
        events           TEXT NOT NULL,
        enabled          INTEGER NOT NULL DEFAULT 1,
        created_at       INTEGER NOT NULL,
        last_delivery_at INTEGER,
        last_status      INTEGER,
        last_error       TEXT
      );
      CREATE TABLE IF NOT EXISTS mail_auto_reply_rules (
        owner_id         TEXT NOT NULL,
        email            TEXT NOT NULL,
        display_name     TEXT NOT NULL DEFAULT '',
        enabled          INTEGER NOT NULL DEFAULT 0,
        enabled_at       INTEGER NOT NULL DEFAULT 0,
        start_utc        INTEGER,
        end_utc          INTEGER,
        subject          TEXT NOT NULL DEFAULT '',
        body             TEXT NOT NULL DEFAULT '',
        cooldown_days    INTEGER NOT NULL DEFAULT 7,
        contacts_only    INTEGER NOT NULL DEFAULT 0,
        allowed_contacts TEXT NOT NULL DEFAULT '[]',
        imap_host        TEXT NOT NULL DEFAULT '',
        imap_port        INTEGER NOT NULL DEFAULT 993,
        imap_tls         TEXT NOT NULL DEFAULT 'implicit',
        imap_user        TEXT NOT NULL DEFAULT '',
        imap_pass_enc    TEXT,
        smtp_host        TEXT NOT NULL DEFAULT '',
        smtp_port        INTEGER NOT NULL DEFAULT 465,
        smtp_tls         TEXT NOT NULL DEFAULT 'implicit',
        smtp_user        TEXT NOT NULL DEFAULT '',
        smtp_pass_enc    TEXT,
        last_poll_at     INTEGER,
        last_error       TEXT,
        updated_at       INTEGER NOT NULL,
        PRIMARY KEY (owner_id, email)
      );
      CREATE TABLE IF NOT EXISTS mail_auto_reply_log (
        owner_id      TEXT NOT NULL,
        account_email TEXT NOT NULL,
        sender_addr   TEXT NOT NULL,
        source_uid    TEXT NOT NULL DEFAULT '',
        replied_at    INTEGER NOT NULL,
        PRIMARY KEY (owner_id, account_email, sender_addr)
      );
      CREATE INDEX IF NOT EXISTS idx_mail_auto_reply_log_acct ON mail_auto_reply_log (owner_id, account_email);
      CREATE TABLE IF NOT EXISTS server_services (
        service_key TEXT PRIMARY KEY,
        enabled     INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        updated_by  TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS record_events (
        workspace   TEXT NOT NULL,
        id          TEXT NOT NULL,
        device      TEXT NOT NULL,
        clock       INTEGER NOT NULL,
        wall_clock  TEXT NOT NULL,
        seq         INTEGER PRIMARY KEY AUTOINCREMENT,
        event_json  TEXT NOT NULL,
        synced_at   INTEGER NOT NULL DEFAULT 0,
        UNIQUE(workspace, id)
      );
      CREATE INDEX IF NOT EXISTS idx_record_events_ws_seq ON record_events (workspace, seq);
      CREATE TABLE IF NOT EXISTS record_blobs (
        workspace    TEXT NOT NULL,
        id           TEXT NOT NULL,
        blob_key     TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        hint         TEXT NOT NULL DEFAULT '',
        size_bytes   INTEGER NOT NULL,
        sha256       TEXT NOT NULL,
        created_at   INTEGER NOT NULL,
        PRIMARY KEY (workspace, id)
      );
      CREATE INDEX IF NOT EXISTS idx_record_blobs_ws ON record_blobs (workspace);
      CREATE TABLE IF NOT EXISTS record_portal_links (
        id             TEXT PRIMARY KEY,
        workspace      TEXT NOT NULL,
        job            TEXT NOT NULL,
        binding        TEXT NOT NULL,
        token_hash     TEXT NOT NULL UNIQUE,
        expires        TEXT NOT NULL,
        revoked        TEXT,
        created        TEXT NOT NULL,
        open_count     INTEGER NOT NULL DEFAULT 0,
        last_opened_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_record_portal_links_ws ON record_portal_links (workspace);
    `);
    /* ⚠ A database created by an earlier build of this branch has `huddles` without the
       column; CREATE IF NOT EXISTS does not add it. Idempotent: checked, then added once. */
    const cols = (this.db.prepare("PRAGMA table_info(huddles)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("require_verification")) this.db.exec("ALTER TABLE huddles ADD COLUMN require_verification INTEGER NOT NULL DEFAULT 0");
  }

  // ── Membership (self-hosted access control) ─────────────────────────────────
  listMembers(): MemberRecord[] {
    const rows = this.db.prepare("SELECT id, role, added_at FROM members ORDER BY added_at").all() as {
      id: string;
      role: Role;
      added_at: number;
    }[];
    return rows.map((r) => ({ id: r.id, role: r.role, addedAt: r.added_at }));
  }
  getMember(id: string): MemberRecord | null {
    const r = this.db.prepare("SELECT id, role, added_at FROM members WHERE id = ?").get(id) as
      | { id: string; role: Role; added_at: number }
      | undefined;
    return r ? { id: r.id, role: r.role, addedAt: r.added_at } : null;
  }
  upsertMember(id: string, role: Role): void {
    this.db
      .prepare(
        "INSERT INTO members (id, role, added_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET role = excluded.role",
      )
      .run(id, role, Date.now());
  }
  removeMember(id: string): void {
    this.db.prepare("DELETE FROM members WHERE id = ?").run(id);
  }

  async loadSnapshot(roomId: string): Promise<RoomSnapshot | null> {
    const row = this.db.prepare("SELECT snapshot FROM rooms WHERE room_id = ?").get(roomId) as
      | { snapshot: string }
      | undefined;
    return row ? (JSON.parse(row.snapshot) as RoomSnapshot) : null;
  }

  async saveSnapshot(roomId: string, snapshot: RoomSnapshot): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO rooms (room_id, snapshot, clock, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET snapshot = excluded.snapshot,
           clock = excluded.clock, updated_at = excluded.updated_at`,
      )
      .run(roomId, JSON.stringify(snapshot), snapshot.clock, Date.now());
    // Snapshot supersedes the persisted op tail up to this clock.
    this.db.prepare("DELETE FROM oplog WHERE room_id = ? AND clock <= ?").run(roomId, snapshot.clock);
  }

  async appendOps(roomId: string, ops: MarkupOp[], clock: number): Promise<void> {
    const stmt = this.db.prepare("INSERT OR IGNORE INTO oplog (room_id, clock, op) VALUES (?, ?, ?)");
    const base = clock - ops.length;
    for (let i = 0; i < ops.length; i++) {
      stmt.run(roomId, base + i + 1, JSON.stringify(ops[i]));
    }
  }

  async opsSince(roomId: string, since: number): Promise<MarkupOp[]> {
    const rows = this.db
      .prepare("SELECT op FROM oplog WHERE room_id = ? AND clock > ? ORDER BY clock")
      .all(roomId, since) as { op: string }[];
    return rows.map((r) => JSON.parse(r.op) as MarkupOp);
  }

  private writeBlobSync(key: string, bytes: Uint8Array, opts?: { ignoreIfExists?: boolean }): void {
    if (this.diskBlobs) {
      if (opts?.ignoreIfExists) {
        const ext = this.db.prepare("SELECT 1 FROM blob_external WHERE key = ?").get(key);
        const inline = this.db.prepare("SELECT 1 FROM blobs WHERE key = ?").get(key);
        if (ext || inline) return;
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      this.diskBlobs.putSync(key, bytes);
      this.db
        .prepare(
          "INSERT INTO blob_external (key, size, sha256) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256",
        )
        .run(key, bytes.byteLength, sha256);
      this.db.prepare("DELETE FROM blobs WHERE key = ?").run(key);
      return;
    }
    this.db
      .prepare(
        opts?.ignoreIfExists
          ? "INSERT OR IGNORE INTO blobs (key, bytes) VALUES (?, ?)"
          : "INSERT INTO blobs (key, bytes) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET bytes = excluded.bytes",
      )
      .run(key, bytes);
  }

  private readBlobSync(key: string): Uint8Array | null {
    if (this.diskBlobs) {
      const ext = this.diskBlobs.getSync(key);
      if (ext !== null) return ext;
    }
    const row = this.db.prepare("SELECT bytes FROM blobs WHERE key = ?").get(key) as
      | { bytes: Uint8Array }
      | undefined;
    return row ? row.bytes : null;
  }

  private headBlobSync(key: string): BlobMeta | null {
    if (this.diskBlobs) {
      const meta = this.db.prepare("SELECT size, sha256 FROM blob_external WHERE key = ?").get(key) as
        | { size: number; sha256: string }
        | undefined;
      if (meta && this.diskBlobs.headSync(key)) {
        return { size: Number(meta.size), etag: meta.sha256 };
      }
    }
    const row = this.db.prepare("SELECT bytes FROM blobs WHERE key = ?").get(key) as
      | { bytes: Uint8Array }
      | undefined;
    if (!row) return null;
    return {
      size: row.bytes.byteLength,
      etag: createHash("sha256").update(row.bytes).digest("hex"),
    };
  }

  private deleteBlobSync(key: string): boolean {
    const c1 = Number(this.db.prepare("DELETE FROM blobs WHERE key = ?").run(key).changes ?? 0);
    const c2 = Number(this.db.prepare("DELETE FROM blob_external WHERE key = ?").run(key).changes ?? 0);
    const c3 = this.diskBlobs ? this.diskBlobs.deleteSync(key) : false;
    return c1 > 0 || c2 > 0 || c3;
  }

  private deleteBlobsByPrefixSync(prefix: string): void {
    if (this.diskBlobs) {
      const rows = this.db
        .prepare("SELECT key FROM blob_external WHERE substr(key, 1, ?) = ?")
        .all(prefix.length, prefix) as { key: string }[];
      this.db.prepare("DELETE FROM blob_external WHERE substr(key, 1, ?) = ?").run(prefix.length, prefix);
      for (const r of rows) this.diskBlobs.deleteSync(r.key);
    }
    this.db.prepare("DELETE FROM blobs WHERE substr(key, 1, ?) = ?").run(prefix.length, prefix);
  }

  blobStats(): { inlineCount: number; inlineBytes: number; externalCount: number; externalBytes: number } {
    const inline = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(length(bytes)), 0) AS b FROM blobs")
      .get() as { n: number; b: number };
    const ext = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM blob_external")
      .get() as { n: number; b: number };
    return {
      inlineCount: Number(inline.n),
      inlineBytes: Number(inline.b),
      externalCount: Number(ext.n),
      externalBytes: Number(ext.b),
    };
  }

  offloadInlineBlobs(opts?: { dryRun?: boolean; vacuum?: boolean }): {
    migratedCount: number;
    migratedBytes: number;
    remainingInlineCount: number;
    dryRun: boolean;
  } {
    if (!this.diskBlobs) {
      throw new Error("offloadInlineBlobs requires SqliteStore to be opened with blobDir");
    }
    const rows = this.db
      .prepare("SELECT key, bytes FROM blobs ORDER BY key")
      .all() as { key: string; bytes: Uint8Array }[];
    const totalBytes = rows.reduce((sum, r) => sum + r.bytes.byteLength, 0);
    if (opts?.dryRun) {
      return {
        migratedCount: rows.length,
        migratedBytes: totalBytes,
        remainingInlineCount: rows.length,
        dryRun: true,
      };
    }

    if (rows.length > 0) {
      const disk = this.diskBlobs;
      this.inTransaction(() => {
        const upsert = this.db.prepare(
          "INSERT INTO blob_external (key, size, sha256) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256",
        );
        const del = this.db.prepare("DELETE FROM blobs WHERE key = ?");
        for (const r of rows) {
          const sha256 = createHash("sha256").update(r.bytes).digest("hex");
          disk.putSync(r.key, r.bytes);
          upsert.run(r.key, r.bytes.byteLength, sha256);
          del.run(r.key);
        }
      });
      if (opts?.vacuum !== false) {
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;");
      }
    }

    return {
      migratedCount: rows.length,
      migratedBytes: totalBytes,
      remainingInlineCount: this.blobStats().inlineCount,
      dryRun: false,
    };
  }

  gcExternalBlobs(opts?: { dryRun?: boolean; minAgeMs?: number; nowMs?: number }): {
    scannedFiles: number;
    orphanCount: number;
    reclaimedBytes: number;
    dryRun: boolean;
  } {
    if (!this.diskBlobs) {
      throw new Error("gcExternalBlobs requires SqliteStore to be opened with blobDir");
    }
    const dryRun = Boolean(opts?.dryRun);
    const minAgeMs = Math.max(0, opts?.minAgeMs ?? 60_000);
    const cutoffMs = (opts?.nowMs ?? Date.now()) - minAgeMs;
    const rows = this.db.prepare("SELECT key FROM blob_external").all() as { key: string }[];
    const liveHashes = new Set(rows.map((r) => createHash("sha256").update(r.key, "utf8").digest("hex")));

    const files = this.diskBlobs.listFilesSync();
    let orphanCount = 0;
    let reclaimedBytes = 0;
    for (const f of files) {
      if (f.mtimeMs > cutoffMs) continue;
      const isOrphanBlob = f.hash !== null && !liveHashes.has(f.hash);
      if (!f.isTemp && !isOrphanBlob) continue;
      orphanCount += 1;
      reclaimedBytes += f.bytes;
      if (!dryRun) {
        try {
          unlinkSync(f.fullPath);
        } catch {
          /* ignore ENOENT under concurrent deletion */
        }
      }
    }
    return { scannedFiles: files.length, orphanCount, reclaimedBytes, dryRun };
  }

  async putBlob(key: string, bytes: Uint8Array): Promise<void> {
    this.writeBlobSync(key, bytes);
  }

  async getBlob(key: string): Promise<Uint8Array | null> {
    return this.readBlobSync(key);
  }

  async headBlob(key: string): Promise<BlobMeta | null> {
    return this.headBlobSync(key);
  }

  async deleteBlob(key: string): Promise<boolean> {
    return this.deleteBlobSync(key);
  }

  asBlobStore(): BlobStore {
    return {
      put: (key, bytes) => this.putBlob(key, bytes),
      get: (key) => this.getBlob(key),
      head: (key) => this.headBlob(key),
      delete: (key) => this.deleteBlob(key),
    };
  }

  // ── The authored permission model (D15(i)) ──────────────────────────────

  /**
   * ⚠ **Stored as JSON and RE-VALIDATED on the way out**, not trusted because it
   * was validated on the way in. The row may have been written by a build that
   * predates a field, or edited with `sqlite3` by an administrator at 2am. A
   * permission model that fails to parse must read as *nothing is authored*, which
   * grants nobody anything — never as a partially-understood model, which grants
   * whatever survived the misreading.
   */
  async loadPermissions(workspaceId: string): Promise<WorkspacePermissions | null> {
    const row = this.db
      .prepare("SELECT model FROM workspace_permissions WHERE workspace_id = ?")
      .get(workspaceId) as { model: string } | undefined;
    if (!row) return null;
    try {
      return WorkspacePermissionsSchema.parse(JSON.parse(row.model));
    } catch {
      return null;
    }
  }

  async savePermissions(model: WorkspacePermissions): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO workspace_permissions (workspace_id, model, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(workspace_id) DO UPDATE SET model = excluded.model, updated_at = excluded.updated_at",
      )
      .run(model.workspaceId, JSON.stringify(model), Date.now());
  }

  // ── Published links + their frozen artifacts (§14.3, §2.7) ─────────────────

  /**
   * ⚠ **Looked up by token HASH.** Nothing here ever holds the token; see
   * `publishedLinks.ts` and `@amalgative/protocol`'s `publishedLink.ts`.
   *
   * ⚠ **Re-validated on the way out**, on `loadPermissions`' reasoning: a row that
   * fails to parse reads as *no such link*, which refuses, rather than as a
   * partially-understood link, which might not.
   */
  async findByTokenHash(tokenHash: string): Promise<PublishedLink | null> {
    const row = this.db.prepare("SELECT link FROM published_links WHERE token_hash = ?").get(tokenHash) as
      | { link: string }
      | undefined;
    return row ? parseLink(row.link) : null;
  }

  async listLinks(workspaceId: string): Promise<PublishedLink[]> {
    const rows = this.db
      .prepare("SELECT link FROM published_links WHERE workspace_id = ? ORDER BY created_at DESC")
      .all(workspaceId) as { link: string }[];
    // ⚠ An unparseable row is dropped from the LISTING rather than taking the
    // listing down: the page an admin opens to revoke things must still open.
    return rows.map((r) => parseLink(r.link)).filter((l): l is PublishedLink => l !== null);
  }

  async saveLink(link: PublishedLink): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO published_links (id, workspace_id, token_hash, link, created_at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET link = excluded.link",
      )
      .run(link.id, link.workspaceId, link.tokenHash, JSON.stringify(link), link.createdAt);
  }

  /**
   * ⚠ **An UPDATE against the stored row, never a re-save of an in-memory copy.**
   * Two readers arriving together would otherwise each write back the count they
   * started with and lose one of them — and a stale copy would un-revoke a link
   * that was revoked between the read and the write.
   */
  async recordAccess(id: string, _at: number): Promise<void> {
    const row = this.db.prepare("SELECT link FROM published_links WHERE id = ?").get(id) as
      | { link: string }
      | undefined;
    const link = row ? parseLink(row.link) : null;
    if (!link) return;
    const next: PublishedLink = { ...link, accessCount: link.accessCount + 1 };
    this.db.prepare("UPDATE published_links SET link = ? WHERE id = ?").run(JSON.stringify(next), id);
  }

  /** ⚠ A stamp, and the FIRST one wins — see `MemoryPublishedLinkStore`. */
  async revokeLink(id: string, at: number): Promise<void> {
    const row = this.db.prepare("SELECT link FROM published_links WHERE id = ?").get(id) as
      | { link: string }
      | undefined;
    const link = row ? parseLink(row.link) : null;
    if (!link || link.revokedAt !== undefined) return;
    const next: PublishedLink = { ...link, revokedAt: at };
    this.db.prepare("UPDATE published_links SET link = ? WHERE id = ?").run(JSON.stringify(next), id);
  }

  async putArtifact(meta: PublishedArtifact, bytes: Uint8Array): Promise<void> {
    this.db
      .prepare(
        "INSERT INTO published_artifacts (link_id, meta, bytes) VALUES (?, ?, ?) " +
          "ON CONFLICT(link_id) DO UPDATE SET meta = excluded.meta, bytes = excluded.bytes",
      )
      .run(meta.linkId, JSON.stringify(PublishedArtifactSchema.parse(meta)), bytes);
  }

  async getArtifact(linkId: string): Promise<{ meta: PublishedArtifact; bytes: Uint8Array } | null> {
    const row = this.db.prepare("SELECT meta, bytes FROM published_artifacts WHERE link_id = ?").get(linkId) as
      | { meta: string; bytes: Uint8Array }
      | undefined;
    if (!row) return null;
    let meta: PublishedArtifact;
    try {
      meta = PublishedArtifactSchema.parse(JSON.parse(row.meta));
    } catch {
      return null;
    }
    const bytes = new Uint8Array(row.bytes);
    // ⚠ Verified against its own hash — a truncated blob column reads as nothing
    // to serve rather than as a short download. See `artifactIsIntact`.
    return artifactIsIntact(meta, bytes) ? { meta, bytes } : null;
  }

  /** ⚠ Revoking drops the bytes — see `MemoryPublishedArtifactStore.deleteArtifact`. */
  async deleteArtifact(linkId: string): Promise<void> {
    this.db.prepare("DELETE FROM published_artifacts WHERE link_id = ?").run(linkId);
  }

  // ── §13.4's history — APPEND-ONLY (amalgative_manage D16) ──────────────────

  /**
   * ⚠ **`INSERT OR IGNORE`, so the FIRST write of an id wins.** The room derives the
   * id from `(author, ts, entity)`, so replaying an op writes nothing new — and an
   * immutable fact that could be overwritten would not be one.
   */
  // ── Draft: the append-only delta record (amalgative_draft §18) ──────────────

  /**
   * ⚠ **`INSERT OR IGNORE`, so a replayed append is a no-op** — `(room_id, branch,
   * seq)` is the key and the room assigns `seq`, so the same delta cannot become two
   * rows. That matters here more than for the oplog: a duplicated delta is a
   * duplicated edit in a drawing's history, and a drafter comparing two versions
   * would see work that never happened twice.
   */
  async appendDraft(roomId: string, entries: readonly DraftLogEntry[]): Promise<void> {
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO draft_log (room_id, branch, seq, entry) VALUES (?, ?, ?, ?)",
    );
    for (const e of entries) {
      // ⚠ Validated on the way in, like history: this is the authoritative record,
      // and an entry that will not parse must not become a row nobody can read back.
      const parsed = DraftLogEntrySchema.parse(e);
      stmt.run(roomId, parsed.branch, parsed.seq, JSON.stringify(parsed));
    }
  }

  async loadDraft(roomId: string): Promise<DraftLogEntry[]> {
    const rows = this.db
      .prepare("SELECT entry FROM draft_log WHERE room_id = ? ORDER BY branch, seq")
      .all(roomId) as { entry: string }[];
    return rows.map((r) => JSON.parse(r.entry) as DraftLogEntry);
  }

  async putDraftState(roomId: string, state: DraftSnapshot): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO draft_state (room_id, state) VALUES (?, ?)
         ON CONFLICT(room_id) DO UPDATE SET state = excluded.state`,
      )
      .run(roomId, JSON.stringify(DraftSnapshotSchema.parse(state)));
  }

  async loadDraftState(roomId: string): Promise<DraftSnapshot | null> {
    const row = this.db.prepare("SELECT state FROM draft_state WHERE room_id = ?").get(roomId) as
      | { state: string }
      | undefined;
    return row ? DraftSnapshotSchema.parse(JSON.parse(row.state)) : null;
  }

  async appendHistory(roomId: string, entries: readonly HistoryEntry[]): Promise<void> {
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO sheet_history (id, room_id, sheet_id, at, entry) VALUES (?, ?, ?, ?, ?)",
    );
    for (const e of entries) {
      // ⚠ Validated on the way in: this is the authoritative record, and an entry
      // that will not parse must not become a row nobody can read back.
      const parsed = HistoryEntrySchema.parse(e);
      stmt.run(parsed.id, roomId, parsed.sheetId, parsed.at, JSON.stringify(parsed));
    }
  }

  /**
   * ⚠ **The TOTAL comes back with the page.** A caller handed a silent window would
   * present a partial record as a whole one — the failure §13.4 exists to prevent.
   *
   * ⚠ **Nothing here narrows.** `Room.sheetHistoryFor(grant)` is where §14.2
   * applies; a host serving straight from this hands over every value in the room.
   */
  async historyFor(
    roomId: string,
    opts: { sheetId?: string; limit?: number; before?: number } = {},
  ): Promise<{ entries: HistoryEntry[]; total: number }> {
    const limit = opts.limit ?? DEFAULT_HISTORY_PAGE;
    const clauses = ["room_id = ?"];
    const args: Array<string | number> = [roomId];
    if (opts.sheetId !== undefined) {
      clauses.push("sheet_id = ?");
      args.push(opts.sheetId);
    }
    if (opts.before !== undefined) {
      clauses.push("at < ?");
      args.push(opts.before);
    }
    const where = clauses.join(" AND ");
    const total = this.db
      .prepare(`SELECT COUNT(*) AS n FROM sheet_history WHERE ${where}`)
      .get(...args) as { n: number };
    const rows = this.db
      // ⚠ `id DESC` as the tie-break so two entries from one commit come back in a
      // stable order rather than whatever the b-tree happened to walk.
      .prepare(`SELECT entry FROM sheet_history WHERE ${where} ORDER BY at DESC, id DESC LIMIT ?`)
      .all(...args, limit) as { entry: string }[];
    const entries = rows
      .map((r) => {
        try {
          return HistoryEntrySchema.parse(JSON.parse(r.entry));
        } catch {
          // ⚠ A bad row is SKIPPED, not fatal. A history is the last thing that
          // should make a room unreadable.
          return null;
        }
      })
      .filter((e): e is HistoryEntry => e !== null);
    return { entries, total: total?.n ?? 0 };
  }

  // ── Huddles (docs/HUDDLE.md §A2.1) ─────────────────────────────────────────

  async createHuddle(h: HuddleRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddles (id, title, host, host_key_hash, mode, open_role, code_hash, code_lookup, password_hash,
           state, round, retention_days, purge_at, created_at, updated_at, require_verification)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(h.id, h.title, h.host, h.hostKeyHash, h.mode, h.openRole, h.codeHash, h.codeLookup, h.passwordHash ?? null,
        h.state, h.round, h.retentionDays, h.purgeAt ?? null, h.createdAt, h.updatedAt, h.requireVerification ? 1 : 0);
  }

  async getHuddle(id: string): Promise<HuddleRecord | null> {
    const r = this.db.prepare("SELECT * FROM huddles WHERE id = ?").get(id) as HuddleRow | undefined;
    return r ? huddleFromRow(r) : null;
  }

  async findHuddleByCodeLookup(codeLookup: string): Promise<HuddleRecord | null> {
    const r = this.db.prepare("SELECT * FROM huddles WHERE code_lookup = ?").get(codeLookup) as HuddleRow | undefined;
    return r ? huddleFromRow(r) : null;
  }

  async updateHuddle(h: HuddleRecord): Promise<void> {
    const res = this.db
      .prepare(
        `UPDATE huddles SET title = ?, host = ?, host_key_hash = ?, mode = ?, open_role = ?, code_hash = ?, code_lookup = ?,
           password_hash = ?, state = ?, round = ?, retention_days = ?, purge_at = ?, updated_at = ?, require_verification = ? WHERE id = ?`,
      )
      .run(h.title, h.host, h.hostKeyHash, h.mode, h.openRole, h.codeHash, h.codeLookup, h.passwordHash ?? null,
        h.state, h.round, h.retentionDays, h.purgeAt ?? null, h.updatedAt, h.requireVerification ? 1 : 0, h.id);
    if (Number(res.changes) === 0) throw new Error(`no huddle ${h.id}`);
  }

  async listHuddles(): Promise<HuddleRecord[]> {
    return (this.db.prepare("SELECT * FROM huddles ORDER BY created_at").all() as HuddleRow[]).map(huddleFromRow);
  }

  async putHuddleDocument(d: HuddleDocumentRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddle_documents (huddle_id, doc_id, name, pdf_hash, bytes, pages, status, position, added_by, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(huddle_id, doc_id) DO UPDATE SET name = excluded.name, pdf_hash = excluded.pdf_hash,
           bytes = excluded.bytes, pages = excluded.pages, status = excluded.status, position = excluded.position`,
      )
      .run(d.huddleId, d.docId, d.name, d.pdfHash, d.bytes, d.pages ?? null, d.status, d.position, d.addedBy, d.addedAt);
  }

  async addHuddleDocument(d: Omit<HuddleDocumentRecord, "position">, pdf: Uint8Array): Promise<AddDocumentResult> {
    return this.inTransaction((): AddDocumentResult => {
      const h = this.db.prepare("SELECT state FROM huddles WHERE id = ?").get(d.huddleId) as { state: string } | undefined;
      if (!h || h.state === "purged") return { ok: false, reason: "gone" };
      if (h.state !== "open") return { ok: false, reason: "not-open" };
      if (this.db.prepare("SELECT 1 FROM huddle_documents WHERE huddle_id = ? AND doc_id = ?").get(d.huddleId, d.docId)) {
        return { ok: false, reason: "exists" };
      }
      const r = this.db.prepare("SELECT COALESCE(MAX(position) + 1, 0) AS p FROM huddle_documents WHERE huddle_id = ?").get(d.huddleId) as { p: number };
      const doc: HuddleDocumentRecord = { ...d, position: Number(r.p) };
      this.writeBlobSync(pdfBlobKey(d.pdfHash), pdf);
      /* ⚠ A plain INSERT: the id was checked above, and a conflict here must fail loudly, never merge. */
      this.db
        .prepare(
          `INSERT INTO huddle_documents (huddle_id, doc_id, name, pdf_hash, bytes, pages, status, position, added_by, added_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(d.huddleId, d.docId, d.name, d.pdfHash, d.bytes, d.pages ?? null, d.status, doc.position, d.addedBy, d.addedAt);
      return { ok: true, doc };
    });
  }

  async patchHuddleDocument(huddleId: string, docId: string, patch: DocumentPatch): Promise<PatchDocumentResult> {
    return this.inTransaction((): PatchDocumentResult => {
      const h = this.db.prepare("SELECT state FROM huddles WHERE id = ?").get(huddleId) as { state: string } | undefined;
      if (!h || h.state === "purged") return { ok: false, reason: "gone" };
      if (h.state !== "open") return { ok: false, reason: "not-open" };
      const r = this.db.prepare("SELECT * FROM huddle_documents WHERE huddle_id = ? AND doc_id = ?").get(huddleId, docId) as HuddleDocRow | undefined;
      if (!r) return { ok: false, reason: "missing" };
      const before: HuddleDocumentRecord = {
        huddleId: r.huddle_id, docId: r.doc_id, name: r.name, pdfHash: r.pdf_hash, bytes: r.bytes,
        ...(r.pages === null ? {} : { pages: r.pages }),
        status: r.status as HuddleDocumentRecord["status"], position: r.position, addedBy: r.added_by, addedAt: r.added_at,
      };
      const doc: HuddleDocumentRecord = { ...before, ...patch };
      this.db
        .prepare("UPDATE huddle_documents SET name = ?, status = ?, position = ? WHERE huddle_id = ? AND doc_id = ?")
        .run(doc.name, doc.status, doc.position, huddleId, docId);
      return { ok: true, before, doc };
    });
  }

  async getVerification(huddleId: string, email: string): Promise<HuddleVerificationRecord | null> {
    const r = this.db.prepare("SELECT challenge, sends FROM huddle_verifications WHERE huddle_id = ? AND email = ?").get(huddleId, email) as
      | { challenge: string | null; sends: string }
      | undefined;
    if (!r) return null;
    return { huddleId, email, ...(r.challenge ? { challenge: JSON.parse(r.challenge) } : {}), sends: JSON.parse(r.sends) as number[] };
  }

  async putVerification(v: HuddleVerificationRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddle_verifications (huddle_id, email, challenge, sends) VALUES (?, ?, ?, ?)
         ON CONFLICT(huddle_id, email) DO UPDATE SET challenge = excluded.challenge, sends = excluded.sends`,
      )
      .run(v.huddleId, v.email, v.challenge ? JSON.stringify(v.challenge) : null, JSON.stringify(v.sends));
  }

  async putDeviceToken(t: HuddleDeviceTokenRecord): Promise<void> {
    this.db
      .prepare("INSERT INTO huddle_device_tokens (token_hash, huddle_id, email, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)")
      .run(t.tokenHash, t.huddleId, t.email, t.createdAt, t.revokedAt ?? null);
  }

  async findDeviceToken(tokenHash: string): Promise<HuddleDeviceTokenRecord | null> {
    const r = this.db.prepare("SELECT * FROM huddle_device_tokens WHERE token_hash = ?").get(tokenHash) as
      | { token_hash: string; huddle_id: string; email: string; created_at: number; revoked_at: number | null }
      | undefined;
    if (!r) return null;
    return { tokenHash: r.token_hash, huddleId: r.huddle_id, email: r.email, createdAt: r.created_at, ...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at }) };
  }

  async revokeDeviceTokens(huddleId: string, email: string, at: number): Promise<void> {
    this.db.prepare("UPDATE huddle_device_tokens SET revoked_at = ? WHERE huddle_id = ? AND email = ? AND revoked_at IS NULL").run(at, huddleId, email);
  }

  async listHuddleDocuments(huddleId: string): Promise<HuddleDocumentRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM huddle_documents WHERE huddle_id = ? ORDER BY position")
      .all(huddleId) as HuddleDocRow[];
    return rows.map((r) => ({
      huddleId: r.huddle_id, docId: r.doc_id, name: r.name, pdfHash: r.pdf_hash, bytes: r.bytes,
      ...(r.pages === null ? {} : { pages: r.pages }),
      status: r.status as HuddleDocumentRecord["status"], position: r.position, addedBy: r.added_by, addedAt: r.added_at,
    }));
  }

  async putHuddleInvite(i: HuddleInviteRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddle_invites (huddle_id, email, role, invited_at, verified_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(huddle_id, email) DO UPDATE SET role = excluded.role, verified_at = excluded.verified_at`,
      )
      .run(i.huddleId, i.email, i.role, i.invitedAt, i.verifiedAt ?? null);
  }

  async removeHuddleInvite(huddleId: string, email: string): Promise<void> {
    this.db.prepare("DELETE FROM huddle_invites WHERE huddle_id = ? AND email = ?").run(huddleId, email);
  }

  async listHuddleInvites(huddleId: string): Promise<HuddleInviteRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM huddle_invites WHERE huddle_id = ? ORDER BY invited_at")
      .all(huddleId) as { huddle_id: string; email: string; role: string; invited_at: number; verified_at: number | null }[];
    return rows.map((r) => ({
      huddleId: r.huddle_id, email: r.email, role: r.role as HuddleInviteRecord["role"], invitedAt: r.invited_at,
      ...(r.verified_at === null ? {} : { verifiedAt: r.verified_at }),
    }));
  }

  async putHuddleRound(r: HuddleRoundRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddle_rounds (huddle_id, round, opened_at, finished_at, finished_by, clocks, artifacts)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(huddle_id, round) DO UPDATE SET finished_at = excluded.finished_at,
           finished_by = excluded.finished_by, clocks = excluded.clocks, artifacts = excluded.artifacts`,
      )
      .run(r.huddleId, r.round, r.openedAt, r.finishedAt ?? null, r.finishedBy ?? null,
        r.clocks === undefined ? null : JSON.stringify(r.clocks),
        r.artifacts === undefined ? null : JSON.stringify(r.artifacts));
  }

  async listHuddleRounds(huddleId: string): Promise<HuddleRoundRecord[]> {
    const rows = this.db.prepare("SELECT * FROM huddle_rounds WHERE huddle_id = ? ORDER BY round").all(huddleId) as {
      huddle_id: string; round: number; opened_at: number; finished_at: number | null; finished_by: string | null;
      clocks: string | null; artifacts: string | null;
    }[];
    return rows.map((r) => ({
      huddleId: r.huddle_id, round: r.round, openedAt: r.opened_at,
      ...(r.finished_at === null ? {} : { finishedAt: r.finished_at }),
      ...(r.finished_by === null ? {} : { finishedBy: r.finished_by }),
      ...(r.clocks === null ? {} : { clocks: JSON.parse(r.clocks) as Record<string, number> }),
      ...(r.artifacts === null ? {} : { artifacts: JSON.parse(r.artifacts) as unknown }),
    }));
  }

  async appendHuddleEvent(e: HuddleEventRecord): Promise<void> {
    this.db
      .prepare("INSERT INTO huddle_events (huddle_id, at, who, what, detail) VALUES (?, ?, ?, ?, ?)")
      .run(e.huddleId, e.at, e.who, e.what, e.detail ?? null);
  }

  async listHuddleEvents(huddleId: string): Promise<HuddleEventRecord[]> {
    /* ⚠ rowid breaks ties: two events in the same millisecond keep the order they happened in. */
    const rows = this.db
      .prepare("SELECT * FROM huddle_events WHERE huddle_id = ? ORDER BY at, rowid")
      .all(huddleId) as { huddle_id: string; at: number; who: string; what: string; detail: string | null }[];
    return rows.map((r) => ({ huddleId: r.huddle_id, at: r.at, who: r.who, what: r.what, ...(r.detail === null ? {} : { detail: r.detail }) }));
  }

  async upsertHuddleHost(h: HuddleHostRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO huddle_hosts (identity, code_hash, added_at, added_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(identity) DO UPDATE SET code_hash = excluded.code_hash`,
      )
      .run(h.identity, h.codeHash, h.addedAt, h.addedBy);
  }

  async getHuddleHost(identity: string): Promise<HuddleHostRecord | null> {
    const r = this.db.prepare("SELECT * FROM huddle_hosts WHERE identity = ?").get(identity) as
      | { identity: string; code_hash: string; added_at: number; added_by: string }
      | undefined;
    return r ? { identity: r.identity, codeHash: r.code_hash, addedAt: r.added_at, addedBy: r.added_by } : null;
  }

  async listHuddleHosts(): Promise<HuddleHostRecord[]> {
    const rows = this.db.prepare("SELECT * FROM huddle_hosts ORDER BY added_at").all() as {
      identity: string; code_hash: string; added_at: number; added_by: string;
    }[];
    return rows.map((r) => ({ identity: r.identity, codeHash: r.code_hash, addedAt: r.added_at, addedBy: r.added_by }));
  }

  async removeHuddleHost(identity: string): Promise<void> {
    this.db.prepare("DELETE FROM huddle_hosts WHERE identity = ?").run(identity);
  }

  async pdfReferences(pdfHash: string): Promise<number> {
    return this.pdfReferencesNow(pdfHash);
  }

  /** Synchronous, so a purge can count and delete inside one transaction with no `await`. */
  /*
   * ⚠⚠ THE ONE COUNT — Huddle documents AND live Plan Room versions (docs/PLANROOM.md §6).
   * Both purges release a PDF only when this is zero. Counting Huddles alone (as it did
   * before the Plan Room) lets purging a Huddle started from a Plan Room delete a drawing
   * the Plan Room still names — `planroomStore.test.ts` asserts it, mutation-proved.
   * A version whose bytes retention removed (`removed_at`) no longer names them.
   */
  private pdfReferencesNow(pdfHash: string): number {
    const h = this.db.prepare("SELECT COUNT(*) AS n FROM huddle_documents WHERE pdf_hash = ?").get(pdfHash) as { n: number };
    const v = this.db.prepare("SELECT COUNT(*) AS n FROM planroom_versions WHERE pdf_hash = ? AND removed_at IS NULL").get(pdfHash) as { n: number };
    return Number(h.n) + Number(v.n);
  }

  /**
   * Run `fn` in ONE transaction. ⚠⚠ `fn` is SYNCHRONOUS, and that is the point.
   *
   * `DatabaseSync` is one connection shared by every request. An `await` between BEGIN
   * and COMMIT lets any other pending continuation run its statements INSIDE this
   * transaction: a document added by an upload in that gap would be rolled back with
   * the purge if the purge then failed — a write that reported success, silently undone
   * — and a second BEGIN would throw. The reference count and the delete it decides must
   * see the same database, and nothing else may run between them (§A8's in-flight-upload
   * hazard). A synchronous body makes that true by construction.
   */
  private inTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /**
   * Delete a Huddle's child rows and rooms, then release every PDF blob nothing else
   * references. Must be called inside `inTransaction`. Returns the released keys, sorted.
   */
  private dropHuddleContentsNow(huddleId: string): string[] {
    const hashes = (this.db
      .prepare("SELECT DISTINCT pdf_hash FROM huddle_documents WHERE huddle_id = ?")
      .all(huddleId) as { pdf_hash: string }[]).map((r) => r.pdf_hash);
    const control = huddleControlRoom(huddleId);
    /* ⚠ An exact prefix via substr, NOT `LIKE 'doc:<id>/%'`: a document id may contain
       `_`, which LIKE reads as "any character", so LIKE could delete another document's
       room. substr compares bytes and has no wildcards to escape. */
    const docPrefix = `doc:${huddleId}/`;
    for (const table of ["huddle_documents", "huddle_invites", "huddle_rounds", "huddle_events", "huddle_verifications", "huddle_device_tokens"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE huddle_id = ?`).run(huddleId);
    }
    /* A room's snapshot, its op log, and anything else keyed by the room — a Huddle's
       rooms are its own, so nothing under these ids may outlive it. */
    for (const table of ["rooms", "oplog", "sheet_history", "draft_log", "draft_state", "room_chat"]) {
      this.db
        .prepare(`DELETE FROM ${table} WHERE room_id = ? OR substr(room_id, 1, ?) = ?`)
        .run(control, docPrefix.length, docPrefix);
    }
    /* Its download links (§A9.2), by exact target prefix — substr, for LIKE's reason above. */
    const linkPrefix = huddleLinkPrefix(huddleId);
    const linkIds = (this.db
      .prepare("SELECT id FROM published_links WHERE substr(json_extract(link, '$.targetId'), 1, ?) = ?")
      .all(linkPrefix.length, linkPrefix) as { id: string }[]).map((r) => r.id);
    for (const id of linkIds) {
      this.db.prepare("DELETE FROM published_links WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM published_artifacts WHERE link_id = ?").run(id);
    }
    /* Rows are gone, so the count below sees only OTHER Huddles' documents. */
    const released: string[] = [];
    for (const hash of hashes) {
      if (this.pdfReferencesNow(hash) > 0) continue;
      if (this.deleteBlobSync(pdfBlobKey(hash))) released.push(pdfBlobKey(hash));
    }
    return released.sort();
  }

  async deleteHuddle(huddleId: string): Promise<string[]> {
    return this.inTransaction(() => {
      this.db.prepare("DELETE FROM huddles WHERE id = ?").run(huddleId);
      return this.dropHuddleContentsNow(huddleId);
    });
  }

  async purgeHuddle(huddleId: string, opts: PurgeOptions): Promise<string[] | null> {
    return this.inTransaction(() => {
      /* ⚠ Read INSIDE the transaction: the state and date the decision rests on are the
         ones the delete acts on, not a copy the sweeper listed an hour's work ago. */
      const row = this.db.prepare("SELECT * FROM huddles WHERE id = ?").get(huddleId) as HuddleRow | undefined;
      if (!row) return null;
      const h = huddleFromRow(row);
      if (h.state === "purged") return null;
      if (opts.onlyIfDue && !isDueForPurge(h, opts.at)) return null;

      const released = this.dropHuddleContentsNow(huddleId);
      /* §A5's round archives are this Huddle's alone — not content-addressed, no count. */
      const prefix = huddleBlobPrefix(huddleId);
      this.deleteBlobsByPrefixSync(prefix);

      const t = tombstoneOf(h, opts.at);
      this.db
        .prepare("UPDATE huddles SET host_key_hash = ?, password_hash = ?, state = ?, purge_at = ?, updated_at = ? WHERE id = ?")
        .run(t.hostKeyHash, t.passwordHash ?? null, t.state, t.purgeAt ?? null, t.updatedAt, huddleId);
      const e = purgeEventOf(h, released, opts);
      this.db
        .prepare("INSERT INTO huddle_events (huddle_id, at, who, what, detail) VALUES (?, ?, ?, ?, ?)")
        .run(e.huddleId, e.at, e.who, e.what, e.detail ?? null);
      return released;
    });
  }

  // ── Plan Rooms (docs/PLANROOM.md §2.1) ─────────────────────────────────────

  async createPlanroom(p: PlanroomRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO planrooms (id, title, host, host_key_hash, mode, open_role, code_hash, code_lookup, password_hash, state,
           lock_mode, retention_days, stale_days, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.title, p.host, p.hostKeyHash, p.mode, p.openRole, p.codeHash, p.codeLookup, p.passwordHash ?? null, p.state,
        p.lockMode, p.retentionDays, p.staleDays, p.createdAt, p.updatedAt, p.deletedAt ?? null);
  }

  async getPlanroom(id: string): Promise<PlanroomRecord | null> {
    const r = this.db.prepare("SELECT * FROM planrooms WHERE id = ?").get(id) as PlanroomRow | undefined;
    return r ? planroomFromRow(r) : null;
  }

  async findPlanroomByCodeLookup(codeLookup: string): Promise<PlanroomRecord | null> {
    const r = this.db.prepare("SELECT * FROM planrooms WHERE code_lookup = ?").get(codeLookup) as PlanroomRow | undefined;
    return r ? planroomFromRow(r) : null;
  }

  async updatePlanroom(p: PlanroomRecord): Promise<void> {
    const res = this.db
      .prepare(
        `UPDATE planrooms SET title = ?, host = ?, host_key_hash = ?, mode = ?, open_role = ?, code_hash = ?, code_lookup = ?,
           password_hash = ?, state = ?, lock_mode = ?, retention_days = ?, stale_days = ?, updated_at = ?, deleted_at = ? WHERE id = ?`,
      )
      .run(p.title, p.host, p.hostKeyHash, p.mode, p.openRole, p.codeHash, p.codeLookup, p.passwordHash ?? null, p.state,
        p.lockMode, p.retentionDays, p.staleDays, p.updatedAt, p.deletedAt ?? null, p.id);
    if (Number(res.changes) === 0) throw new Error(`no plan room ${p.id}`);
  }

  async listPlanrooms(): Promise<PlanroomRecord[]> {
    return (this.db.prepare("SELECT * FROM planrooms ORDER BY created_at").all() as PlanroomRow[]).map(planroomFromRow);
  }

  /** Is this Plan Room live? Read inside a transaction by every mutation below. */
  private planroomOpenNow(planroomId: string): boolean {
    const r = this.db.prepare("SELECT state FROM planrooms WHERE id = ?").get(planroomId) as { state: string } | undefined;
    return !!r && r.state === "open";
  }
  private folderExistsNow(planroomId: string, path: string): boolean {
    return path === "/" || !!this.db.prepare("SELECT 1 FROM planroom_folders WHERE planroom_id = ? AND path = ?").get(planroomId, path);
  }
  private fileNow(planroomId: string, fileId: string): PlanroomFileRecord | null {
    const r = this.db.prepare("SELECT * FROM planroom_files WHERE planroom_id = ? AND file_id = ?").get(planroomId, fileId) as PlanroomFileRow | undefined;
    return r ? fileFromRow(r) : null;
  }
  private nameTakenNow(planroomId: string, folder: string, name: string, exceptFileId?: string): boolean {
    const r = this.db
      .prepare("SELECT file_id FROM planroom_files WHERE planroom_id = ? AND folder = ? AND name_key = ?")
      .get(planroomId, folder, nameKey(name)) as { file_id: string } | undefined;
    return !!r && r.file_id !== exceptFileId;
  }
  private nextPositionNow(planroomId: string, folder: string): number {
    const r = this.db.prepare("SELECT COALESCE(MAX(position) + 1, 0) AS p FROM planroom_files WHERE planroom_id = ? AND folder = ?").get(planroomId, folder) as { p: number };
    return Number(r.p);
  }

  async listFolders(planroomId: string): Promise<string[]> {
    const rows = this.db.prepare("SELECT path FROM planroom_folders WHERE planroom_id = ?").all(planroomId) as { path: string }[];
    return ["/", ...rows.map((r) => r.path)].sort();
  }

  async createFolder(planroomId: string, path: string, by: string, at: number): Promise<FolderResult> {
    return this.inTransaction((): FolderResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      if (this.folderExistsNow(planroomId, path)) return { ok: false, reason: "exists" };
      const parent = parentFolder(path);
      if (parent === null || !this.folderExistsNow(planroomId, parent)) return { ok: false, reason: "no-parent" };
      this.db.prepare("INSERT INTO planroom_folders (planroom_id, path, created_at, created_by) VALUES (?, ?, ?, ?)").run(planroomId, path, at, by);
      return { ok: true };
    });
  }

  async moveFolder(planroomId: string, from: string, to: string): Promise<FolderResult> {
    return this.inTransaction((): FolderResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      if (from === "/" || !this.folderExistsNow(planroomId, from)) return { ok: false, reason: "missing" };
      if (isWithinFolder(to, from)) return { ok: false, reason: "into-itself" };
      if (this.folderExistsNow(planroomId, to)) return { ok: false, reason: "exists" };
      const parent = parentFolder(to);
      if (parent === null || !this.folderExistsNow(planroomId, parent)) return { ok: false, reason: "no-parent" };
      /* ⚠ Every path under `from`, by whole segments (isWithinFolder), rewritten in this one
         transaction — never a LIKE, whose `_` and `%` would match other folders. */
      const rewrite = (p: string) => to + p.slice(from.length);
      const folders = (this.db.prepare("SELECT path FROM planroom_folders WHERE planroom_id = ?").all(planroomId) as { path: string }[])
        .map((r) => r.path).filter((p) => isWithinFolder(p, from));
      for (const p of folders) this.db.prepare("UPDATE planroom_folders SET path = ? WHERE planroom_id = ? AND path = ?").run(rewrite(p), planroomId, p);
      const files = (this.db.prepare("SELECT file_id, folder FROM planroom_files WHERE planroom_id = ?").all(planroomId) as { file_id: string; folder: string }[])
        .filter((f) => isWithinFolder(f.folder, from));
      for (const f of files) this.db.prepare("UPDATE planroom_files SET folder = ? WHERE planroom_id = ? AND file_id = ?").run(rewrite(f.folder), planroomId, f.file_id);
      return { ok: true };
    });
  }

  async deleteFolder(planroomId: string, path: string): Promise<FolderResult> {
    return this.inTransaction((): FolderResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      if (path === "/" || !this.folderExistsNow(planroomId, path)) return { ok: false, reason: "missing" };
      const sub = (this.db.prepare("SELECT path FROM planroom_folders WHERE planroom_id = ?").all(planroomId) as { path: string }[])
        .some((r) => r.path !== path && isWithinFolder(r.path, path));
      const files = this.db.prepare("SELECT 1 FROM planroom_files WHERE planroom_id = ? AND folder = ? LIMIT 1").get(planroomId, path);
      if (sub || files) return { ok: false, reason: "not-empty" };
      this.db.prepare("DELETE FROM planroom_folders WHERE planroom_id = ? AND path = ?").run(planroomId, path);
      return { ok: true };
    });
  }

  async addFile(f: NewFile, pdf: Uint8Array): Promise<AddFileResult> {
    return this.inTransaction((): AddFileResult => {
      if (!this.planroomOpenNow(f.planroomId)) return { ok: false, reason: "gone" };
      if (!this.folderExistsNow(f.planroomId, f.folder)) return { ok: false, reason: "no-folder" };
      if (this.fileNow(f.planroomId, f.fileId)) return { ok: false, reason: "id-exists" };
      if (this.nameTakenNow(f.planroomId, f.folder, f.name)) return { ok: false, reason: "name-taken" };
      const file: PlanroomFileRecord = {
        planroomId: f.planroomId, fileId: f.fileId, folder: f.folder, name: f.name, position: this.nextPositionNow(f.planroomId, f.folder),
        currentVersion: 1, addedBy: f.addedBy, addedAt: f.addedAt,
      };
      const version: PlanroomVersionRecord = {
        planroomId: f.planroomId, fileId: f.fileId, version: 1, pdfHash: f.pdfHash, bytes: f.bytes, author: f.addedBy, at: f.addedAt,
        ...(f.note ? { note: f.note } : {}),
      };
      this.writeBlobSync(pdfBlobKey(f.pdfHash), pdf);
      this.db
        .prepare(`INSERT INTO planroom_files (planroom_id, file_id, folder, name, name_key, position, current_version, added_by, added_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(file.planroomId, file.fileId, file.folder, file.name, nameKey(file.name), file.position, 1, file.addedBy, file.addedAt);
      this.insertVersionNow(version);
      return { ok: true, file, version };
    });
  }

  private insertVersionNow(v: PlanroomVersionRecord): void {
    this.db
      .prepare(`INSERT INTO planroom_versions (planroom_id, file_id, version, pdf_hash, bytes, author, at, note, removed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(v.planroomId, v.fileId, v.version, v.pdfHash, v.bytes, v.author, v.at, v.note ?? null, v.removedAt ?? null);
  }

  async getFile(planroomId: string, fileId: string): Promise<PlanroomFileRecord | null> {
    return this.fileNow(planroomId, fileId);
  }

  async listFiles(planroomId: string): Promise<PlanroomFileRecord[]> {
    const rows = this.db.prepare("SELECT * FROM planroom_files WHERE planroom_id = ? ORDER BY folder, position, file_id").all(planroomId) as PlanroomFileRow[];
    return rows.map(fileFromRow);
  }

  async patchFile(planroomId: string, fileId: string, patch: { name?: string; folder?: string; position?: number }): Promise<PatchFileResult> {
    return this.inTransaction((): PatchFileResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      const before = this.fileNow(planroomId, fileId);
      if (!before) return { ok: false, reason: "missing" };
      const folder = patch.folder ?? before.folder;
      const name = patch.name ?? before.name;
      if (!this.folderExistsNow(planroomId, folder)) return { ok: false, reason: "no-folder" };
      if (this.nameTakenNow(planroomId, folder, name, fileId)) return { ok: false, reason: "name-taken" };
      const moved = folder !== before.folder;
      const position = patch.position ?? (moved ? this.nextPositionNow(planroomId, folder) : before.position);
      this.db
        .prepare("UPDATE planroom_files SET folder = ?, name = ?, name_key = ?, position = ? WHERE planroom_id = ? AND file_id = ?")
        .run(folder, name, nameKey(name), position, planroomId, fileId);
      return { ok: true, file: { ...before, folder, name, position } };
    });
  }

  async deleteFile(planroomId: string, fileId: string): Promise<DeleteFileResult> {
    return this.inTransaction((): DeleteFileResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      const f = this.fileNow(planroomId, fileId);
      if (!f) return { ok: false, reason: "missing" };
      if (f.checkout) return { ok: false, reason: "checked-out", checkout: f.checkout };
      return { ok: true, released: this.dropFileNow(planroomId, fileId) };
    });
  }

  /**
   * Everything a file owns, gone; each PDF blob released only if the ONE count says nothing
   * else names it. Must run inside `inTransaction`. Returns the released keys, sorted.
   */
  private dropFileNow(planroomId: string, fileId: string): string[] {
    const hashes = (this.db.prepare("SELECT DISTINCT pdf_hash FROM planroom_versions WHERE planroom_id = ? AND file_id = ? AND removed_at IS NULL")
      .all(planroomId, fileId) as { pdf_hash: string }[]).map((r) => r.pdf_hash);
    const sets = (this.db.prepare("SELECT id FROM planroom_markup_sets WHERE planroom_id = ? AND file_id = ?").all(planroomId, fileId) as { id: string }[]).map((r) => r.id);
    for (const id of sets) this.deleteBlobSync(markupSetBlobKey(planroomId, id));
    for (const table of ["planroom_files", "planroom_versions", "planroom_markup_sets", "planroom_reviews", "planroom_shares"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE planroom_id = ? AND file_id = ?`).run(planroomId, fileId);
    }
    const room = planroomFileRoom(planroomId, fileId);
    for (const table of ["rooms", "oplog", "sheet_history", "draft_log", "draft_state", "room_chat"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE room_id = ?`).run(room);
    }
    /* Its share links — by exact target prefix via substr, never LIKE (`_` is a wildcard). */
    this.dropLinksWithPrefixNow(`${planroomLinkPrefix(planroomId)}${fileId}@`);
    return this.releaseUnreferencedNow(hashes);
  }

  private dropLinksWithPrefixNow(prefix: string): void {
    const ids = (this.db
      .prepare("SELECT id FROM published_links WHERE substr(json_extract(link, '$.targetId'), 1, ?) = ?")
      .all(prefix.length, prefix) as { id: string }[]).map((r) => r.id);
    for (const id of ids) {
      this.db.prepare("DELETE FROM published_links WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM published_artifacts WHERE link_id = ?").run(id);
    }
  }

  private releaseUnreferencedNow(hashes: readonly string[]): string[] {
    const released: string[] = [];
    for (const hash of new Set(hashes)) {
      if (this.pdfReferencesNow(hash) > 0) continue;
      if (this.deleteBlobSync(pdfBlobKey(hash))) released.push(pdfBlobKey(hash));
    }
    return released.sort();
  }

  async listVersions(planroomId: string, fileId: string): Promise<PlanroomVersionRecord[]> {
    const rows = this.db.prepare("SELECT * FROM planroom_versions WHERE planroom_id = ? AND file_id = ? ORDER BY version DESC").all(planroomId, fileId) as PlanroomVersionRow[];
    return rows.map(versionFromRow);
  }

  async checkout(planroomId: string, fileId: string, c: CheckoutRecord): Promise<CheckoutResult> {
    return this.inTransaction((): CheckoutResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      const f = this.fileNow(planroomId, fileId);
      if (!f) return { ok: false, reason: "missing" };
      /* ⚠ Re-checked HERE: two people pressing Check out together — exactly one wins. */
      if (f.checkout) return { ok: false, reason: "held", checkout: f.checkout };
      this.db
        .prepare("UPDATE planroom_files SET checkout_holder = ?, checkout_since = ?, checkout_mode = ?, checkout_note = ? WHERE planroom_id = ? AND file_id = ?")
        .run(c.holder, c.since, c.mode, c.note ?? null, planroomId, fileId);
      return { ok: true, file: { ...f, checkout: { ...c } } };
    });
  }

  async checkin(planroomId: string, fileId: string, holder: string, v: NewVersion, pdf: Uint8Array): Promise<CheckinResult> {
    return this.inTransaction((): CheckinResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      const f = this.fileNow(planroomId, fileId);
      if (!f) return { ok: false, reason: "missing" };
      /* ⚠⚠ The holder is re-checked in the SAME transaction as the write. A lock broken by
         the host a moment ago must refuse this, not be overtaken by it. */
      if (!f.checkout || f.checkout.holder !== holder) return { ok: false, reason: "not-holder", checkout: f.checkout ?? null };
      const cur = this.db.prepare("SELECT pdf_hash FROM planroom_versions WHERE planroom_id = ? AND file_id = ? AND version = ?").get(planroomId, fileId, f.currentVersion) as { pdf_hash: string } | undefined;
      let version: PlanroomVersionRecord | null = null;
      if (!cur || cur.pdf_hash !== v.pdfHash) {
        version = {
          planroomId, fileId, version: f.currentVersion + 1, pdfHash: v.pdfHash, bytes: v.bytes, author: holder, at: v.at,
          ...(v.note ? { note: v.note } : {}),
        };
        this.writeBlobSync(pdfBlobKey(v.pdfHash), pdf);
        this.insertVersionNow(version);
      }
      this.db
        .prepare(`UPDATE planroom_files SET current_version = ?, checkout_holder = NULL, checkout_since = NULL, checkout_mode = NULL,
                  checkout_note = NULL WHERE planroom_id = ? AND file_id = ?`)
        .run(version ? version.version : f.currentVersion, planroomId, fileId);
      const { checkout: _released, ...rest } = f;
      return { ok: true, file: { ...rest, currentVersion: version ? version.version : f.currentVersion }, version };
    });
  }

  async releaseCheckout(planroomId: string, fileId: string, holder?: string): Promise<ReleaseResult> {
    return this.inTransaction((): ReleaseResult => {
      if (!this.planroomOpenNow(planroomId)) return { ok: false, reason: "gone" };
      const f = this.fileNow(planroomId, fileId);
      if (!f) return { ok: false, reason: "missing" };
      if (!f.checkout) return { ok: false, reason: "not-held" };
      if (holder !== undefined && f.checkout.holder !== holder) return { ok: false, reason: "not-holder", checkout: f.checkout };
      this.db
        .prepare("UPDATE planroom_files SET checkout_holder = NULL, checkout_since = NULL, checkout_mode = NULL, checkout_note = NULL WHERE planroom_id = ? AND file_id = ?")
        .run(planroomId, fileId);
      return { ok: true, released: f.checkout };
    });
  }

  async putPlanroomInvite(i: PlanroomInviteRecord): Promise<void> {
    this.db
      .prepare(`INSERT INTO planroom_invites (planroom_id, email, role, invited_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(planroom_id, email) DO UPDATE SET role = excluded.role`)
      .run(i.planroomId, i.email, i.role, i.invitedAt);
  }
  async removePlanroomInvite(planroomId: string, email: string): Promise<void> {
    this.db.prepare("DELETE FROM planroom_invites WHERE planroom_id = ? AND email = ?").run(planroomId, email);
  }
  async listPlanroomInvites(planroomId: string): Promise<PlanroomInviteRecord[]> {
    const rows = this.db.prepare("SELECT * FROM planroom_invites WHERE planroom_id = ? ORDER BY invited_at, email").all(planroomId) as
      { planroom_id: string; email: string; role: string; invited_at: number }[];
    return rows.map((r) => ({ planroomId: r.planroom_id, email: r.email, role: r.role as PlanroomInviteRecord["role"], invitedAt: r.invited_at }));
  }

  async appendPlanroomEvent(e: PlanroomEventRecord): Promise<void> {
    this.db.prepare("INSERT INTO planroom_events (planroom_id, at, who, what, detail) VALUES (?, ?, ?, ?, ?)").run(e.planroomId, e.at, e.who, e.what, e.detail ?? null);
  }
  async listPlanroomEvents(planroomId: string): Promise<PlanroomEventRecord[]> {
    const rows = this.db.prepare("SELECT * FROM planroom_events WHERE planroom_id = ? ORDER BY at, rowid").all(planroomId) as
      { planroom_id: string; at: number; who: string; what: string; detail: string | null }[];
    return rows.map((r) => ({ planroomId: r.planroom_id, at: r.at, who: r.who, what: r.what, ...(r.detail === null ? {} : { detail: r.detail }) }));
  }

  /** Is this version present with its bytes? The pins below refuse anything else. */
  private versionLiveNow(planroomId: string, fileId: string, version: number): "live" | "missing" | "removed" {
    const r = this.db.prepare("SELECT removed_at FROM planroom_versions WHERE planroom_id = ? AND file_id = ? AND version = ?").get(planroomId, fileId, version) as
      { removed_at: number | null } | undefined;
    return !r ? "missing" : r.removed_at === null ? "live" : "removed";
  }

  async putShare(sh: PlanroomShareRecord): Promise<PinResult> {
    return this.inTransaction((): PinResult => {
      if (!this.planroomOpenNow(sh.planroomId)) return { ok: false, reason: "gone" };
      const live = this.versionLiveNow(sh.planroomId, sh.fileId, sh.version);
      if (live !== "live") return { ok: false, reason: live };
      this.db
        .prepare("INSERT INTO planroom_shares (link_id, planroom_id, file_id, version, password_hash, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(sh.linkId, sh.planroomId, sh.fileId, sh.version, sh.passwordHash ?? null, sh.expiresAt ?? null, sh.revokedAt ?? null);
      return { ok: true };
    });
  }
  async getShare(linkId: string): Promise<PlanroomShareRecord | null> {
    const r = this.db.prepare("SELECT * FROM planroom_shares WHERE link_id = ?").get(linkId) as
      { link_id: string; planroom_id: string; file_id: string; version: number; password_hash: string | null; expires_at: number | null; revoked_at: number | null } | undefined;
    if (!r) return null;
    return {
      linkId: r.link_id, planroomId: r.planroom_id, fileId: r.file_id, version: r.version,
      ...(r.password_hash === null ? {} : { passwordHash: r.password_hash }),
      ...(r.expires_at === null ? {} : { expiresAt: r.expires_at }),
      ...(r.revoked_at === null ? {} : { revokedAt: r.revoked_at }),
    };
  }
  async revokeShare(linkId: string, at: number): Promise<void> {
    this.db.prepare("UPDATE planroom_shares SET revoked_at = ? WHERE link_id = ? AND revoked_at IS NULL").run(at, linkId);
  }

  async putReview(r: PlanroomReviewRecord): Promise<PinResult> {
    return this.inTransaction((): PinResult => {
      if (!this.planroomOpenNow(r.planroomId)) return { ok: false, reason: "gone" };
      const live = this.versionLiveNow(r.planroomId, r.fileId, r.version);
      if (live !== "live") return { ok: false, reason: live };
      this.db
        .prepare("INSERT INTO planroom_reviews (planroom_id, file_id, version, huddle_id, doc_id, at, by) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(r.planroomId, r.fileId, r.version, r.huddleId, r.docId, r.at, r.by);
      return { ok: true };
    });
  }
  private reviewsWhere(where: string, arg: string): PlanroomReviewRecord[] {
    const rows = this.db.prepare(`SELECT * FROM planroom_reviews WHERE ${where} = ? ORDER BY at, doc_id`).all(arg) as
      { planroom_id: string; file_id: string; version: number; huddle_id: string; doc_id: string; at: number; by: string }[];
    return rows.map((r) => ({ planroomId: r.planroom_id, fileId: r.file_id, version: r.version, huddleId: r.huddle_id, docId: r.doc_id, at: r.at, by: r.by }));
  }
  async listReviewsOfHuddle(huddleId: string): Promise<PlanroomReviewRecord[]> {
    return this.reviewsWhere("huddle_id", huddleId);
  }
  async listReviews(planroomId: string): Promise<PlanroomReviewRecord[]> {
    return this.reviewsWhere("planroom_id", planroomId);
  }

  async addMarkupSet(m: PlanroomMarkupSetRecord, json: Uint8Array): Promise<MarkupSetResult> {
    return this.inTransaction((): MarkupSetResult => {
      if (!this.planroomOpenNow(m.planroomId)) return { ok: false, reason: "gone" };
      const prior = this.db.prepare("SELECT * FROM planroom_markup_sets WHERE huddle_id = ? AND round = ? AND doc_id = ?").get(m.huddleId, m.round, m.docId) as MarkupSetRow | undefined;
      if (prior) return { ok: true, set: markupSetFromRow(prior), created: false };
      /* ⚠ The version must still EXIST; its bytes may have been removed — a markup set about
         a version whose PDF retention took is still the record of what was said about it. */
      if (this.versionLiveNow(m.planroomId, m.fileId, m.version) === "missing") return { ok: false, reason: "missing" };
      this.writeBlobSync(markupSetBlobKey(m.planroomId, m.id), json);
      this.db
        .prepare(`INSERT INTO planroom_markup_sets (id, planroom_id, file_id, version, name, huddle_id, round, doc_id, markups, at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(m.id, m.planroomId, m.fileId, m.version, m.name, m.huddleId, m.round, m.docId, m.markups, m.at);
      return { ok: true, set: { ...m }, created: true };
    });
  }
  async listMarkupSets(planroomId: string): Promise<PlanroomMarkupSetRecord[]> {
    const rows = this.db.prepare("SELECT * FROM planroom_markup_sets WHERE planroom_id = ? ORDER BY at, id").all(planroomId) as MarkupSetRow[];
    return rows.map(markupSetFromRow);
  }
  async deleteMarkupSet(planroomId: string, id: string): Promise<boolean> {
    return this.inTransaction(() => {
      const res = this.db.prepare("DELETE FROM planroom_markup_sets WHERE planroom_id = ? AND id = ?").run(planroomId, id);
      if (Number(res.changes) === 0) return false;
      this.deleteBlobSync(markupSetBlobKey(planroomId, id));
      return true;
    });
  }

  async applyRetention(planroomId: string, now: number): Promise<{ removed: { fileId: string; version: number }[]; released: string[] }> {
    return this.inTransaction(() => {
      const row = this.db.prepare("SELECT * FROM planrooms WHERE id = ?").get(planroomId) as PlanroomRow | undefined;
      if (!row || row.state !== "open") return { removed: [], released: [] };
      const p = planroomFromRow(row);
      const files = (this.db.prepare("SELECT * FROM planroom_files WHERE planroom_id = ?").all(planroomId) as PlanroomFileRow[]).map(fileFromRow);
      const versions = (this.db.prepare("SELECT * FROM planroom_versions WHERE planroom_id = ?").all(planroomId) as PlanroomVersionRow[]).map(versionFromRow);
      /* ⚠⚠ The pins are read HERE, in the same transaction as the delete — a share minted or
         a Huddle started a moment ago pins its version before this can remove it. */
      const pins = new Set<string>();
      const shares = this.db.prepare("SELECT file_id, version, expires_at, revoked_at FROM planroom_shares WHERE planroom_id = ?").all(planroomId) as
        { file_id: string; version: number; expires_at: number | null; revoked_at: number | null }[];
      for (const s of shares) {
        if (shareIsLive({ ...(s.expires_at === null ? {} : { expiresAt: s.expires_at }), ...(s.revoked_at === null ? {} : { revokedAt: s.revoked_at }) }, now)) pins.add(`${s.file_id}@${s.version}`);
      }
      for (const m of this.db.prepare("SELECT file_id, version FROM planroom_markup_sets WHERE planroom_id = ?").all(planroomId) as { file_id: string; version: number }[]) {
        pins.add(`${m.file_id}@${m.version}`);
      }
      /* A review pins only while its Huddle still exists — a purged Huddle's tombstone reviews nothing. */
      const reviews = this.db
        .prepare(`SELECT r.file_id, r.version FROM planroom_reviews r JOIN huddles h ON h.id = r.huddle_id
                  WHERE r.planroom_id = ? AND h.state != 'purged'`)
        .all(planroomId) as { file_id: string; version: number }[];
      for (const r of reviews) pins.add(`${r.file_id}@${r.version}`);

      const victims = retentionVictims(p, files, versions, (f, v) => pins.has(`${f}@${v}`), now);
      const hashes: string[] = [];
      for (const v of victims) {
        const vr = versions.find((x) => x.fileId === v.fileId && x.version === v.version)!;
        this.db.prepare("UPDATE planroom_versions SET removed_at = ? WHERE planroom_id = ? AND file_id = ? AND version = ?").run(now, planroomId, v.fileId, v.version);
        hashes.push(vr.pdfHash);
      }
      return { removed: victims, released: this.releaseUnreferencedNow(hashes) };
    });
  }

  async deletePlanroom(planroomId: string, at: number, by: string): Promise<string[] | null> {
    return this.inTransaction(() => {
      const row = this.db.prepare("SELECT * FROM planrooms WHERE id = ?").get(planroomId) as PlanroomRow | undefined;
      if (!row || row.state !== "open") return null;
      const p = planroomFromRow(row);
      const hashes = (this.db.prepare("SELECT DISTINCT pdf_hash FROM planroom_versions WHERE planroom_id = ? AND removed_at IS NULL").all(planroomId) as { pdf_hash: string }[]).map((r) => r.pdf_hash);
      for (const table of ["planroom_folders", "planroom_files", "planroom_versions", "planroom_invites", "planroom_events", "planroom_shares", "planroom_reviews", "planroom_markup_sets"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE planroom_id = ?`).run(planroomId);
      }
      const control = planroomControlRoom(planroomId);
      const docPrefix = `doc:${planroomId}/`;
      for (const table of ["rooms", "oplog", "sheet_history", "draft_log", "draft_state", "room_chat"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE room_id = ? OR substr(room_id, 1, ?) = ?`).run(control, docPrefix.length, docPrefix);
      }
      this.dropLinksWithPrefixNow(planroomLinkPrefix(planroomId));
      const own = planroomBlobPrefix(planroomId);
      this.deleteBlobsByPrefixSync(own);
      const released = this.releaseUnreferencedNow(hashes);
      const t = planroomTombstoneOf(p, at);
      this.db
        .prepare("UPDATE planrooms SET host_key_hash = ?, password_hash = NULL, state = ?, updated_at = ?, deleted_at = ? WHERE id = ?")
        .run(t.hostKeyHash, t.state, t.updatedAt, t.deletedAt ?? null, planroomId);
      /* ⚠ The one surviving event: the rest named every member and what they did. */
      this.db.prepare("INSERT INTO planroom_events (planroom_id, at, who, what, detail) VALUES (?, ?, ?, ?, ?)")
        .run(planroomId, at, by, "delete", JSON.stringify({ released: released.length }));
      return released;
    });
  }

  async appendChatMessage(msg: ChatMessage): Promise<void> {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO room_chat (id, room_id, sender, sender_name, body, at, reply_to, doc_id, page)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id,
        msg.room,
        msg.sender,
        msg.senderName,
        msg.body,
        msg.at,
        msg.replyTo ?? null,
        msg.docId ?? null,
        msg.page ?? null,
      );
  }

  async listChatMessages(
    room: string,
    opts?: { before?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, CHAT_PAGE_MAX));
    const rows = (
      opts?.before !== undefined
        ? this.db
            .prepare(
              "SELECT id, room_id, sender, sender_name, body, at, reply_to, doc_id, page FROM room_chat WHERE room_id = ? AND at < ? ORDER BY at DESC LIMIT ?",
            )
            .all(room, opts.before, limit + 1)
        : this.db
            .prepare(
              "SELECT id, room_id, sender, sender_name, body, at, reply_to, doc_id, page FROM room_chat WHERE room_id = ? ORDER BY at DESC LIMIT ?",
            )
            .all(room, limit + 1)
    ) as ChatRow[];
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    return {
      messages: sliced.reverse().map(chatFromRow),
      hasMore,
    };
  }

  async deleteRoomChat(room: string): Promise<void> {
    this.db.prepare("DELETE FROM room_chat WHERE room_id = ?").run(room);
  }

  async listChatRoomStats(): Promise<Array<{ room: string; count: number; lastAt: number }>> {
    const rows = this.db
      .prepare("SELECT room_id, COUNT(*) AS cnt, MAX(at) AS last_at FROM room_chat GROUP BY room_id ORDER BY last_at DESC")
      .all() as Array<{ room_id: string; cnt: number; last_at: number }>;
    return rows.map((r) => ({ room: r.room_id, count: r.cnt, lastAt: r.last_at }));
  }

  /** Create a consistent, self-contained SQLite snapshot at `destPath` while WAL is active. */
  backupTo(destPath: string): void {
    this.db.prepare("VACUUM INTO ?").run(destPath);
  }

  createScopedToken(rec: {
    id: string;
    label: string;
    scope: "workspace-owner" | "admin-ops" | "admin-readonly";
    workspaceId: string;
    tokenHash: string;
    createdAt: number;
    createdBy: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO scoped_tokens (id, label, scope, workspace_id, token_hash, created_at, created_by, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(rec.id, rec.label, rec.scope, rec.workspaceId, rec.tokenHash, rec.createdAt, rec.createdBy);
  }

  listScopedTokens(workspaceId: string): Array<{
    id: string;
    label: string;
    scope: string;
    workspaceId: string;
    createdAt: number;
    createdBy: string;
    revokedAt: number | null;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, label, scope, workspace_id, created_at, created_by, revoked_at
         FROM scoped_tokens WHERE workspace_id = ? ORDER BY created_at DESC`,
      )
      .all(workspaceId) as Array<{
      id: string;
      label: string;
      scope: string;
      workspace_id: string;
      created_at: number;
      created_by: string;
      revoked_at: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      scope: r.scope,
      workspaceId: r.workspace_id,
      createdAt: r.created_at,
      createdBy: r.created_by,
      revokedAt: r.revoked_at,
    }));
  }

  findActiveScopedToken(
    tokenHash: string,
    workspaceId: string,
    scope: string,
  ): { id: string; label: string; scope: string; workspaceId: string } | null {
    const r = this.db
      .prepare(
        `SELECT id, label, scope, workspace_id FROM scoped_tokens
         WHERE token_hash = ? AND workspace_id = ? AND scope = ? AND revoked_at IS NULL`,
      )
      .get(tokenHash, workspaceId, scope) as
      | { id: string; label: string; scope: string; workspace_id: string }
      | undefined;
    return r ? { id: r.id, label: r.label, scope: r.scope, workspaceId: r.workspace_id } : null;
  }

  revokeScopedToken(id: string, revokedAt: number): boolean {
    const info = this.db
      .prepare("UPDATE scoped_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(revokedAt, id);
    return Number(info.changes) > 0;
  }

  listSheetRoomsSummary(): Array<{
    roomId: string;
    projectId: string;
    docId: string | null;
    sheetIds: string[];
    updatedAt: number;
  }> {
    const rows = this.db
      .prepare("SELECT room_id, snapshot, updated_at FROM rooms ORDER BY updated_at DESC, room_id ASC")
      .all() as Array<{ room_id: string; snapshot: string; updated_at: number }>;
    const out: Array<{ roomId: string; projectId: string; docId: string | null; sheetIds: string[]; updatedAt: number }> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.snapshot) as { sheet?: unknown };
        if (!parsed || typeof parsed.sheet !== "object" || parsed.sheet === null || Array.isArray(parsed.sheet)) continue;
        const roomParts = parseRoomId(r.room_id);
        out.push({
          roomId: r.room_id,
          projectId: roomParts?.projectId ?? r.room_id,
          docId: roomParts?.docId ?? null,
          sheetIds: Object.keys(parsed.sheet as Record<string, unknown>).sort(),
          updatedAt: r.updated_at,
        });
      } catch {
        /* ignore malformed snapshot rows */
      }
    }
    return out;
  }

  putDraftCheckpoint(roomId: string, cp: DraftCheckpoint): void {
    const parsed = DraftCheckpointSchema.parse(cp);
    this.db
      .prepare(
        `INSERT INTO draft_checkpoints (room_id, branch, seq, created_at, created_by, snapshot)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, branch, seq) DO UPDATE SET
           created_at = excluded.created_at,
           created_by = excluded.created_by,
           snapshot = excluded.snapshot`,
      )
      .run(roomId, parsed.branch, parsed.seq, parsed.createdAt, parsed.createdBy, JSON.stringify(parsed.snapshot));
  }

  latestDraftCheckpoint(roomId: string, branch: string): DraftCheckpoint | null {
    const row = this.db
      .prepare(
        `SELECT branch, seq, created_at, created_by, snapshot
         FROM draft_checkpoints WHERE room_id = ? AND branch = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(roomId, branch) as
      | { branch: string; seq: number; created_at: number; created_by: string; snapshot: string }
      | undefined;
    if (!row) return null;
    return DraftCheckpointSchema.parse({
      branch: row.branch,
      seq: row.seq,
      createdAt: row.created_at,
      createdBy: row.created_by,
      snapshot: JSON.parse(row.snapshot) as Record<string, unknown>,
    });
  }

  countDraftDeltasAfter(roomId: string, branch: string, seq: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM draft_log WHERE room_id = ? AND branch = ? AND seq > ?")
      .get(roomId, branch, seq) as { n: number };
    return Number(row.n);
  }

  createDraftSpace(s: DraftSpaceRecord): void {
    this.db
      .prepare(
        `INSERT INTO draft_spaces (id, title, host, host_key_hash, mode, open_role, code_hash, code_lookup, password_hash, state, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.title,
        s.host,
        s.hostKeyHash,
        s.mode,
        s.openRole,
        s.codeHash,
        s.codeLookup,
        s.passwordHash ?? null,
        s.state,
        s.createdAt,
        s.updatedAt,
        s.deletedAt ?? null,
      );
  }

  getDraftSpace(id: string): DraftSpaceRecord | null {
    const row = this.db.prepare("SELECT * FROM draft_spaces WHERE id = ?").get(id) as DraftSpaceRow | undefined;
    return row ? draftSpaceFromRow(row) : null;
  }

  findDraftSpaceByCodeLookup(codeLookup: string): DraftSpaceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM draft_spaces WHERE code_lookup = ?")
      .get(codeLookup) as DraftSpaceRow | undefined;
    return row ? draftSpaceFromRow(row) : null;
  }

  listDraftSpaces(): DraftSpaceRecord[] {
    const rows = this.db.prepare("SELECT * FROM draft_spaces ORDER BY created_at DESC").all() as DraftSpaceRow[];
    return rows.map(draftSpaceFromRow);
  }

  updateDraftSpace(s: DraftSpaceRecord): void {
    this.db
      .prepare(
        `UPDATE draft_spaces SET title = ?, host = ?, host_key_hash = ?, mode = ?, open_role = ?,
         code_hash = ?, code_lookup = ?, password_hash = ?, state = ?, updated_at = ?, deleted_at = ?
         WHERE id = ?`,
      )
      .run(
        s.title,
        s.host,
        s.hostKeyHash,
        s.mode,
        s.openRole,
        s.codeHash,
        s.codeLookup,
        s.passwordHash ?? null,
        s.state,
        s.updatedAt,
        s.deletedAt ?? null,
        s.id,
      );
  }

  listDraftSpaceInvites(spaceId: string): DraftSpaceInviteRecord[] {
    const rows = this.db
      .prepare("SELECT space_id, email, role, invited_at FROM draft_space_invites WHERE space_id = ? ORDER BY invited_at ASC")
      .all(spaceId) as Array<{ space_id: string; email: string; role: DraftSpaceInviteRole; invited_at: number }>;
    return rows.map((r) => ({ spaceId: r.space_id, email: r.email, role: r.role, invitedAt: r.invited_at }));
  }

  putDraftSpaceInvite(inv: DraftSpaceInviteRecord): void {
    this.db
      .prepare(
        `INSERT INTO draft_space_invites (space_id, email, role, invited_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(space_id, email) DO UPDATE SET role = excluded.role, invited_at = excluded.invited_at`,
      )
      .run(inv.spaceId, inv.email, inv.role, inv.invitedAt);
  }

  removeDraftSpaceInvite(spaceId: string, email: string): boolean {
    const info = this.db
      .prepare("DELETE FROM draft_space_invites WHERE space_id = ? AND email = ?")
      .run(spaceId, email);
    return Number(info.changes) > 0;
  }

  createDraftSpaceDrawing(d: DraftSpaceDrawingRecord): void {
    this.db
      .prepare(
        `INSERT INTO draft_space_drawings (space_id, drawing_id, name, room_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(d.spaceId, d.drawingId, d.name, d.roomId, d.createdBy, d.createdAt);
  }

  getDraftSpaceDrawing(spaceId: string, drawingId: string): DraftSpaceDrawingRecord | null {
    const r = this.db
      .prepare("SELECT * FROM draft_space_drawings WHERE space_id = ? AND drawing_id = ?")
      .get(spaceId, drawingId) as DraftDrawingRow | undefined;
    return r ? draftDrawingFromRow(r) : null;
  }

  listDraftSpaceDrawings(spaceId: string): DraftSpaceDrawingRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM draft_space_drawings WHERE space_id = ? ORDER BY created_at ASC")
      .all(spaceId) as DraftDrawingRow[];
    return rows.map(draftDrawingFromRow);
  }

  putDraftSpaceAsset(a: DraftSpaceAssetRecord, bytes: Uint8Array): void {
    this.inTransaction(() => {
      this.writeBlobSync(`draft-asset/${a.sha256}`, bytes, { ignoreIfExists: true });
      this.db
        .prepare(
          `INSERT INTO draft_space_assets (space_id, asset_id, name, content_type, sha256, bytes, uploaded_by, uploaded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(a.spaceId, a.assetId, a.name, a.contentType, a.sha256, a.bytes, a.uploadedBy, a.uploadedAt);
    });
  }

  getDraftSpaceAsset(spaceId: string, assetId: string): DraftSpaceAssetRecord | null {
    const r = this.db
      .prepare("SELECT * FROM draft_space_assets WHERE space_id = ? AND asset_id = ?")
      .get(spaceId, assetId) as DraftAssetRow | undefined;
    return r ? draftAssetFromRow(r) : null;
  }

  listDraftSpaceAssets(spaceId: string): DraftSpaceAssetRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM draft_space_assets WHERE space_id = ? ORDER BY uploaded_at ASC")
      .all(spaceId) as DraftAssetRow[];
    return rows.map(draftAssetFromRow);
  }

  deleteDraftSpace(spaceId: string, deletedAt: number): boolean {
    return this.inTransaction(() => {
      const existing = this.getDraftSpace(spaceId);
      if (!existing || existing.state === "deleted") return false;
      const drawings = this.listDraftSpaceDrawings(spaceId);
      const assets = this.listDraftSpaceAssets(spaceId);
      this.db.prepare("DELETE FROM draft_space_invites WHERE space_id = ?").run(spaceId);
      this.db.prepare("DELETE FROM draft_space_drawings WHERE space_id = ?").run(spaceId);
      this.db.prepare("DELETE FROM draft_space_assets WHERE space_id = ?").run(spaceId);
      for (const d of drawings) {
        for (const tbl of ["rooms", "oplog", "draft_log", "draft_state", "draft_checkpoints", "room_chat"]) {
          this.db.prepare(`DELETE FROM ${tbl} WHERE room_id = ?`).run(d.roomId);
        }
      }
      this.db.prepare("DELETE FROM room_chat WHERE room_id = ?").run(`project:${spaceId}`);
      for (const a of assets) {
        const ref = this.db
          .prepare("SELECT COUNT(*) AS n FROM draft_space_assets WHERE sha256 = ?")
          .get(a.sha256) as { n: number };
        if (Number(ref.n) === 0) {
          this.deleteBlobSync(`draft-asset/${a.sha256}`);
        }
      }
      this.db
        .prepare("UPDATE draft_spaces SET state = 'deleted', updated_at = ?, deleted_at = ? WHERE id = ?")
        .run(deletedAt, deletedAt, spaceId);
      return true;
    });
  }

  // ── Multi-signer envelopes (Redline 0.9.23+) ──────────────────────────────
  saveSignRequest(row: SignRequestRow): void {
    this.db
      .prepare(
        `INSERT INTO sign_requests (id, owner_key_hash, envelope_json, meta_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           owner_key_hash = excluded.owner_key_hash,
           envelope_json = excluded.envelope_json,
           meta_json = excluded.meta_json,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.id,
        row.ownerKeyHash,
        row.envelopeJson,
        row.metaJson ?? "{}",
        row.status,
        row.createdAt,
        row.updatedAt,
      );
  }

  getSignRequest(id: string): SignRequestRow | null {
    const r = this.db
      .prepare(
        "SELECT id, owner_key_hash, envelope_json, meta_json, status, created_at, updated_at FROM sign_requests WHERE id = ?",
      )
      .get(id) as
      | {
          id: string;
          owner_key_hash: string;
          envelope_json: string;
          meta_json: string;
          status: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      ownerKeyHash: r.owner_key_hash,
      envelopeJson: r.envelope_json,
      metaJson: r.meta_json,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listSignRequests(limit = 200): SignRequestRow[] {
    const clamped = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT id, owner_key_hash, envelope_json, meta_json, status, created_at, updated_at FROM sign_requests ORDER BY updated_at DESC LIMIT ?",
      )
      .all(clamped) as {
      id: string;
      owner_key_hash: string;
      envelope_json: string;
      meta_json: string;
      status: string;
      created_at: number;
      updated_at: number;
    }[];
    return rows.map((r) => ({
      id: r.id,
      ownerKeyHash: r.owner_key_hash,
      envelopeJson: r.envelope_json,
      metaJson: r.meta_json,
      status: r.status,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  deleteSignRequest(id: string): boolean {
    const res = this.db.prepare("DELETE FROM sign_requests WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ── Identity sessions & email challenges (Milestone 4) ─────────────────────
  createAuthChallenge(row: AuthChallengeRow): void {
    this.db
      .prepare(
        `INSERT INTO auth_challenges (id, email, code_hash, magic_hash, created_at, expires_at, attempts_left, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.email, row.codeHash, row.magicHash, row.createdAt, row.expiresAt, row.attemptsLeft, row.consumedAt);
  }

  getAuthChallenge(id: string): AuthChallengeRow | null {
    const r = this.db
      .prepare(
        `SELECT id, email, code_hash, magic_hash, created_at, expires_at, attempts_left, consumed_at
         FROM auth_challenges WHERE id = ?`,
      )
      .get(id) as AuthChallengeDbRow | undefined;
    return r ? authChallengeFromRow(r) : null;
  }

  findAuthChallengeByMagicHash(magicHash: string): AuthChallengeRow | null {
    const r = this.db
      .prepare(
        `SELECT id, email, code_hash, magic_hash, created_at, expires_at, attempts_left, consumed_at
         FROM auth_challenges WHERE magic_hash = ?`,
      )
      .get(magicHash) as AuthChallengeDbRow | undefined;
    return r ? authChallengeFromRow(r) : null;
  }

  updateAuthChallengeAttempts(id: string, attemptsLeft: number): void {
    this.db.prepare("UPDATE auth_challenges SET attempts_left = ? WHERE id = ? AND consumed_at IS NULL").run(attemptsLeft, id);
  }

  consumeAuthChallenge(id: string, now: number): boolean {
    const res = this.db
      .prepare("UPDATE auth_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?")
      .run(now, id, now);
    return Number(res.changes ?? 0) > 0;
  }

  recentAuthChallengeTimes(email: string, sinceMs: number): number[] {
    const rows = this.db
      .prepare("SELECT created_at FROM auth_challenges WHERE email = ? AND created_at > ? ORDER BY created_at ASC")
      .all(email, sinceMs) as Array<{ created_at: number }>;
    return rows.map((r) => r.created_at);
  }

  pruneAuthChallenges(now: number): number {
    const res = this.db.prepare("DELETE FROM auth_challenges WHERE expires_at <= ? OR consumed_at IS NOT NULL").run(now);
    return Number(res.changes ?? 0);
  }

  createAuthSession(row: AuthSessionRow): void {
    this.db
      .prepare(
        `INSERT INTO auth_sessions (id, identity, name, provider, token_hash, created_at, expires_at, last_seen, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.identity, row.name, row.provider, row.tokenHash, row.createdAt, row.expiresAt, row.lastSeen, row.revokedAt);
  }

  findActiveAuthSessionByTokenHash(tokenHash: string, now: number): AuthSessionRow | null {
    const r = this.db
      .prepare(
        `SELECT id, identity, name, provider, token_hash, created_at, expires_at, last_seen, revoked_at
         FROM auth_sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?`,
      )
      .get(tokenHash, now) as AuthSessionDbRow | undefined;
    return r ? authSessionFromRow(r) : null;
  }

  touchAuthSession(id: string, now: number): void {
    this.db.prepare("UPDATE auth_sessions SET last_seen = ? WHERE id = ?").run(now, id);
  }

  listAuthSessions(limit = 200): AuthSessionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, identity, name, provider, token_hash, created_at, expires_at, last_seen, revoked_at
         FROM auth_sessions ORDER BY created_at DESC LIMIT ?`,
      )
      .all(Math.max(1, Math.min(limit, 500))) as AuthSessionDbRow[];
    return rows.map(authSessionFromRow);
  }

  revokeAuthSession(id: string, now: number): boolean {
    const res = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
    return Number(res.changes ?? 0) > 0;
  }

  revokeAuthSessionsForIdentity(identity: string, now: number): number {
    const res = this.db.prepare("UPDATE auth_sessions SET revoked_at = ? WHERE identity = ? AND revoked_at IS NULL").run(now, identity);
    return Number(res.changes ?? 0);
  }

  listAuthSessionsForIdentity(identity: string, now: number): AuthSessionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, identity, name, provider, token_hash, created_at, expires_at, last_seen, revoked_at
         FROM auth_sessions WHERE identity = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 100`,
      )
      .all(identity, now) as AuthSessionDbRow[];
    return rows.map(authSessionFromRow);
  }

  revokeOtherAuthSessions(identity: string, keepId: string, now: number): number {
    const res = this.db
      .prepare("UPDATE auth_sessions SET revoked_at = ? WHERE identity = ? AND id != ? AND revoked_at IS NULL")
      .run(now, identity, keepId);
    return Number(res.changes ?? 0);
  }

  pruneExpiredAuthSessions(now: number, graceMs = 30 * 86_400_000): number {
    const cutoff = now - Math.max(0, graceMs);
    const res = this.db
      .prepare("DELETE FROM auth_sessions WHERE (revoked_at IS NOT NULL AND revoked_at <= ?) OR expires_at <= ?")
      .run(cutoff, cutoff);
    return Number(res.changes ?? 0);
  }

  // ── Durable Audit Log & Outbound Webhooks ─────────────────────────────────
  appendAudit(entry: { at: number; actor: string; action: string; target: string; detail?: string }): number {
    const res = this.db
      .prepare("INSERT INTO audit_log (at, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)")
      .run(entry.at, entry.actor, entry.action, entry.target, entry.detail ?? "");
    const id = Number(res.lastInsertRowid);
    if (id > 10_000 && id % 50 === 0) {
      this.db.prepare("DELETE FROM audit_log WHERE id <= ?").run(id - 10_000);
    }
    return id;
  }

  listAudit(opts: { limit?: number; action?: string; beforeId?: number } = {}): AuditEntry[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.action) {
      where.push("action = ?");
      params.push(opts.action);
    }
    if (typeof opts.beforeId === "number" && Number.isFinite(opts.beforeId)) {
      where.push("id < ?");
      params.push(opts.beforeId);
    }
    const sql = `SELECT id, at, actor, action, target, detail FROM audit_log ${
      where.length ? `WHERE ${where.join(" AND ")}` : ""
    } ORDER BY id DESC LIMIT ?`;
    params.push(limit);
    const rows = this.db.prepare(sql).all(...params) as Array<{
      id: number;
      at: number;
      actor: string;
      action: string;
      target: string;
      detail: string;
    }>;
    return rows;
  }

  createWebhook(row: WebhookRecord): void {
    this.db
      .prepare(
        `INSERT INTO webhooks (id, url, secret, events, enabled, created_at, last_delivery_at, last_status, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.url,
        row.secret,
        JSON.stringify(row.events),
        row.enabled ? 1 : 0,
        row.createdAt,
        row.lastDeliveryAt,
        row.lastStatus,
        row.lastError,
      );
  }

  getWebhook(id: string): WebhookRecord | null {
    const r = this.db
      .prepare(
        `SELECT id, url, secret, events, enabled, created_at, last_delivery_at, last_status, last_error
         FROM webhooks WHERE id = ?`,
      )
      .get(id) as WebhookDbRow | undefined;
    return r ? webhookFromRow(r) : null;
  }

  listWebhooks(): WebhookRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, url, secret, events, enabled, created_at, last_delivery_at, last_status, last_error
         FROM webhooks ORDER BY created_at DESC`,
      )
      .all() as WebhookDbRow[];
    return rows.map(webhookFromRow);
  }

  deleteWebhook(id: string): boolean {
    const res = this.db.prepare("DELETE FROM webhooks WHERE id = ?").run(id);
    return Number(res.changes ?? 0) > 0;
  }

  recordWebhookDelivery(id: string, res: { at: number; status: number | null; error: string | null }): void {
    this.db
      .prepare("UPDATE webhooks SET last_delivery_at = ?, last_status = ?, last_error = ? WHERE id = ?")
      .run(res.at, res.status, res.error, id);
  }

  pruneOldAudit(olderThanMs: number): number {
    const res = this.db.prepare("DELETE FROM audit_log WHERE at < ?").run(olderThanMs);
    return Number(res.changes ?? 0);
  }

  quickIntegrityCheck(): { ok: boolean; detail: string } {
    try {
      const rows = this.db.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: string }>;
      const values = rows.map((r) => String(r.quick_check ?? Object.values(r)[0] ?? ""));
      const ok = values.length === 1 && values[0] === "ok";
      return { ok, detail: values.join("; ") || "unknown" };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }

  runMaintenance(opts: { now?: number; auditRetentionDays?: number; sessionGraceMs?: number } = {}): {
    challenges: number;
    sessions: number;
    audit: number;
  } {
    const now = opts.now ?? Date.now();
    const challenges = this.pruneAuthChallenges(now);
    const sessions = this.pruneExpiredAuthSessions(now, opts.sessionGraceMs ?? 30 * 86_400_000);
    const days = opts.auditRetentionDays ?? 90;
    const audit = days > 0 ? this.pruneOldAudit(now - days * 86_400_000) : 0;
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
      /* ignore */
    }
    return { challenges, sessions, audit };
  }

  // ── Mail Auto-Reply (self-hosted 24/7 relay for Amalgative Mail) ──────────
  getMailAutoReplyRule(ownerId: string, email: string): MailAutoReplyRuleRecord | null {
    const row = this.db
      .prepare("SELECT * FROM mail_auto_reply_rules WHERE owner_id = ? AND email = ?")
      .get(ownerId, email) as MailAutoReplyDbRow | undefined;
    return row ? mailAutoReplyFromRow(row) : null;
  }

  listEnabledMailAutoReplyRules(): MailAutoReplyRuleRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mail_auto_reply_rules WHERE enabled = 1 ORDER BY updated_at ASC")
      .all() as MailAutoReplyDbRow[];
    return rows.map(mailAutoReplyFromRow);
  }

  upsertMailAutoReplyRule(rec: MailAutoReplyRuleRecord): void {
    this.db
      .prepare(
        `INSERT INTO mail_auto_reply_rules (
           owner_id, email, display_name, enabled, enabled_at, start_utc, end_utc,
           subject, body, cooldown_days, contacts_only, allowed_contacts,
           imap_host, imap_port, imap_tls, imap_user, imap_pass_enc,
           smtp_host, smtp_port, smtp_tls, smtp_user, smtp_pass_enc,
           last_poll_at, last_error, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, email) DO UPDATE SET
           display_name     = excluded.display_name,
           enabled          = excluded.enabled,
           enabled_at       = excluded.enabled_at,
           start_utc        = excluded.start_utc,
           end_utc          = excluded.end_utc,
           subject          = excluded.subject,
           body             = excluded.body,
           cooldown_days    = excluded.cooldown_days,
           contacts_only    = excluded.contacts_only,
           allowed_contacts = excluded.allowed_contacts,
           imap_host        = excluded.imap_host,
           imap_port        = excluded.imap_port,
           imap_tls         = excluded.imap_tls,
           imap_user        = excluded.imap_user,
           imap_pass_enc    = excluded.imap_pass_enc,
           smtp_host        = excluded.smtp_host,
           smtp_port        = excluded.smtp_port,
           smtp_tls         = excluded.smtp_tls,
           smtp_user        = excluded.smtp_user,
           smtp_pass_enc    = excluded.smtp_pass_enc,
           last_poll_at     = excluded.last_poll_at,
           last_error       = excluded.last_error,
           updated_at       = excluded.updated_at`,
      )
      .run(
        rec.ownerId,
        rec.email,
        rec.displayName,
        rec.enabled ? 1 : 0,
        rec.enabledAt,
        rec.startUtc,
        rec.endUtc,
        rec.subject,
        rec.body,
        rec.cooldownDays,
        rec.contactsOnly ? 1 : 0,
        JSON.stringify(rec.allowedContacts),
        rec.imapHost,
        rec.imapPort,
        rec.imapTls,
        rec.imapUser,
        rec.imapPassEnc,
        rec.smtpHost,
        rec.smtpPort,
        rec.smtpTls,
        rec.smtpUser,
        rec.smtpPassEnc,
        rec.lastPollAt,
        rec.lastError,
        rec.updatedAt,
      );
  }

  updateMailAutoReplyPollStatus(
    ownerId: string,
    email: string,
    status: { lastPollAt: number; lastError: string | null },
  ): void {
    this.db
      .prepare("UPDATE mail_auto_reply_rules SET last_poll_at = ?, last_error = ? WHERE owner_id = ? AND email = ?")
      .run(status.lastPollAt, status.lastError, ownerId, email);
  }

  deleteMailAutoReplyRule(ownerId: string, email: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM mail_auto_reply_log WHERE owner_id = ? AND account_email = ?")
        .run(ownerId, email);
      const info = this.db
        .prepare("DELETE FROM mail_auto_reply_rules WHERE owner_id = ? AND email = ?")
        .run(ownerId, email);
      this.db.exec("COMMIT");
      return Number(info.changes) > 0;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  getMailAutoReplyLogEntry(
    ownerId: string,
    accountEmail: string,
    senderAddr: string,
  ): { repliedAt: number } | null {
    const row = this.db
      .prepare(
        "SELECT replied_at FROM mail_auto_reply_log WHERE owner_id = ? AND account_email = ? AND sender_addr = ?",
      )
      .get(ownerId, accountEmail, senderAddr) as { replied_at: number } | undefined;
    return row ? { repliedAt: row.replied_at } : null;
  }

  recordMailAutoReplySent(
    ownerId: string,
    accountEmail: string,
    senderAddr: string,
    sourceUid: string,
    repliedAt: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO mail_auto_reply_log (owner_id, account_email, sender_addr, source_uid, replied_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, account_email, sender_addr) DO UPDATE SET
           source_uid = excluded.source_uid,
           replied_at = excluded.replied_at`,
      )
      .run(ownerId, accountEmail, senderAddr, sourceUid, repliedAt);
  }

  countMailAutoReplyLog(ownerId: string, accountEmail: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM mail_auto_reply_log WHERE owner_id = ? AND account_email = ?")
      .get(ownerId, accountEmail) as { n: number };
    return Number(row.n);
  }

  clearMailAutoReplyLog(ownerId: string, accountEmail: string): number {
    const info = this.db
      .prepare("DELETE FROM mail_auto_reply_log WHERE owner_id = ? AND account_email = ?")
      .run(ownerId, accountEmail);
    return Number(info.changes);
  }

  // ── Per-service toggles (self-hosted admin menu) ───────────────────────────
  listServiceToggles(): ServiceToggleRecord[] {
    const rows = this.db
      .prepare("SELECT service_key, enabled, updated_at, updated_by FROM server_services ORDER BY service_key")
      .all() as { service_key: string; enabled: number; updated_at: number; updated_by: string }[];
    return rows.map((r) => ({
      key: r.service_key,
      enabled: r.enabled !== 0,
      updatedAt: r.updated_at,
      updatedBy: r.updated_by,
    }));
  }

  setServiceToggle(key: string, enabled: boolean, updatedBy: string, updatedAt = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO server_services (service_key, enabled, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(service_key) DO UPDATE SET
           enabled = excluded.enabled,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(key, enabled ? 1 : 0, updatedAt, updatedBy);
  }

  deleteServiceToggle(key: string): boolean {
    const info = this.db.prepare("DELETE FROM server_services WHERE service_key = ?").run(key);
    return Number(info.changes) > 0;
  }

  // ── Amalgative Record append-only event log & blob metadata ───────────────
  syncRecordEvents(
    workspace: string,
    incoming: readonly RecordEventRowInput[],
    opts?: { sinceSeq?: number | null; nowMs?: number },
  ): { accepted: number; totalEvents: number; cursor: string; events: unknown[] } {
    const sinceSeq =
      typeof opts?.sinceSeq === "number" && Number.isFinite(opts.sinceSeq) && opts.sinceSeq >= 0
        ? Math.floor(opts.sinceSeq)
        : null;
    const nowMs = opts?.nowMs ?? Date.now();
    const collidingIds = new Set<string>();
    let accepted = 0;

    this.inTransaction(() => {
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO record_events (workspace, id, device, clock, wall_clock, event_json, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const getExisting = this.db.prepare(
        "SELECT event_json FROM record_events WHERE workspace = ? AND id = ?",
      );
      for (const item of incoming) {
        const info = insert.run(workspace, item.id, item.device, item.clock, item.wallClock, item.eventJson, nowMs);
        if (Number(info.changes) > 0) {
          accepted += 1;
        } else {
          const existing = getExisting.get(workspace, item.id) as { event_json: string } | undefined;
          if (existing && existing.event_json !== item.eventJson) {
            collidingIds.add(item.id);
          }
        }
      }
    });

    const stats = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS max_seq FROM record_events WHERE workspace = ?")
      .get(workspace) as { n: number; max_seq: number };

    const rows = (
      sinceSeq === null
        ? this.db
            .prepare("SELECT seq, id, event_json FROM record_events WHERE workspace = ? ORDER BY seq ASC")
            .all(workspace)
        : this.db
            .prepare("SELECT seq, id, event_json FROM record_events WHERE workspace = ? AND seq > ? ORDER BY seq ASC")
            .all(workspace, sinceSeq)
    ) as { seq: number; id: string; event_json: string }[];

    const includedIds = new Set(rows.map((r) => r.id));
    if (collidingIds.size > 0) {
      const fetchById = this.db.prepare(
        "SELECT seq, id, event_json FROM record_events WHERE workspace = ? AND id = ?",
      );
      for (const cid of collidingIds) {
        if (includedIds.has(cid)) continue;
        const hit = fetchById.get(workspace, cid) as { seq: number; id: string; event_json: string } | undefined;
        if (hit) {
          rows.push(hit);
          includedIds.add(hit.id);
        }
      }
      rows.sort((a, b) => a.seq - b.seq);
    }

    const events: unknown[] = [];
    for (const r of rows) {
      try {
        events.push(JSON.parse(r.event_json));
      } catch {
        /* skip corrupt JSON row */
      }
    }

    return {
      accepted,
      totalEvents: Number(stats.n),
      cursor: String(stats.max_seq),
      events,
    };
  }

  listRecordEvents(workspace: string, opts?: { sinceSeq?: number | null; limit?: number }): Array<{ seq: number; event: Record<string, unknown> }> {
    const sinceSeq =
      typeof opts?.sinceSeq === "number" && Number.isFinite(opts.sinceSeq) && opts.sinceSeq >= 0
        ? Math.floor(opts.sinceSeq)
        : null;
    const limit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(5000, Math.floor(opts.limit))
      : 1000;
    const rows = (
      sinceSeq === null
        ? this.db
            .prepare("SELECT seq, event_json FROM record_events WHERE workspace = ? ORDER BY seq ASC LIMIT ?")
            .all(workspace, limit)
        : this.db
            .prepare("SELECT seq, event_json FROM record_events WHERE workspace = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
            .all(workspace, sinceSeq, limit)
    ) as { seq: number; event_json: string }[];
    const out: Array<{ seq: number; event: Record<string, unknown> }> = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.event_json);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push({ seq: r.seq, event: parsed as Record<string, unknown> });
        }
      } catch {
        /* skip corrupt JSON */
      }
    }
    return out;
  }

  listRecordWorkspaces(): RecordWorkspaceSummary[] {
    const evRows = this.db
      .prepare(
        `SELECT workspace, COUNT(*) AS event_count, COALESCE(MAX(seq), 0) AS last_seq, MAX(synced_at) AS last_synced_at
         FROM record_events
         GROUP BY workspace`,
      )
      .all() as { workspace: string; event_count: number; last_seq: number; last_synced_at: number | null }[];
    const blobRows = this.db
      .prepare(
        `SELECT workspace, COUNT(*) AS blob_count, COALESCE(SUM(size_bytes), 0) AS blob_bytes, MAX(created_at) AS last_blob_at
         FROM record_blobs
         GROUP BY workspace`,
      )
      .all() as { workspace: string; blob_count: number; blob_bytes: number; last_blob_at: number | null }[];

    const byWs = new Map<string, RecordWorkspaceSummary>();
    for (const r of evRows) {
      byWs.set(r.workspace, {
        workspace: r.workspace,
        eventCount: Number(r.event_count),
        lastSeq: Number(r.last_seq),
        lastSyncedAt: r.last_synced_at && r.last_synced_at > 0 ? Number(r.last_synced_at) : null,
        blobCount: 0,
        blobBytes: 0,
      });
    }
    for (const r of blobRows) {
      const cur = byWs.get(r.workspace);
      if (cur) {
        cur.blobCount = Number(r.blob_count);
        cur.blobBytes = Number(r.blob_bytes);
        if (r.last_blob_at && (!cur.lastSyncedAt || r.last_blob_at > cur.lastSyncedAt)) {
          cur.lastSyncedAt = Number(r.last_blob_at);
        }
      } else {
        byWs.set(r.workspace, {
          workspace: r.workspace,
          eventCount: 0,
          lastSeq: 0,
          lastSyncedAt: r.last_blob_at ? Number(r.last_blob_at) : null,
          blobCount: Number(r.blob_count),
          blobBytes: Number(r.blob_bytes),
        });
      }
    }
    return [...byWs.values()].sort((a, b) => (b.lastSyncedAt ?? 0) - (a.lastSyncedAt ?? 0) || a.workspace.localeCompare(b.workspace));
  }

  recordTotals(): { workspaceCount: number; eventCount: number; blobCount: number; blobBytes: number } {
    const workspaces = this.listRecordWorkspaces();
    let eventCount = 0;
    let blobCount = 0;
    let blobBytes = 0;
    for (const w of workspaces) {
      eventCount += w.eventCount;
      blobCount += w.blobCount;
      blobBytes += w.blobBytes;
    }
    return { workspaceCount: workspaces.length, eventCount, blobCount, blobBytes };
  }

  getRecordBlobMeta(workspace: string, id: string): RecordBlobMeta | null {
    const r = this.db
      .prepare(
        "SELECT workspace, id, blob_key, content_type, hint, size_bytes, sha256, created_at FROM record_blobs WHERE workspace = ? AND id = ?",
      )
      .get(workspace, id) as
      | {
          workspace: string;
          id: string;
          blob_key: string;
          content_type: string;
          hint: string;
          size_bytes: number;
          sha256: string;
          created_at: number;
        }
      | undefined;
    if (!r) return null;
    return {
      workspace: r.workspace,
      id: r.id,
      blobKey: r.blob_key,
      contentType: r.content_type,
      hint: r.hint,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      createdAt: Number(r.created_at),
    };
  }

  listRecordBlobMeta(workspace?: string): RecordBlobMeta[] {
    const sql = workspace !== undefined
      ? "SELECT workspace, id, blob_key, content_type, hint, size_bytes, sha256, created_at FROM record_blobs WHERE workspace = ? ORDER BY created_at DESC, id DESC"
      : "SELECT workspace, id, blob_key, content_type, hint, size_bytes, sha256, created_at FROM record_blobs ORDER BY created_at DESC, id DESC";
    const rows = (workspace !== undefined ? this.db.prepare(sql).all(workspace) : this.db.prepare(sql).all()) as {
      workspace: string;
      id: string;
      blob_key: string;
      content_type: string;
      hint: string;
      size_bytes: number;
      sha256: string;
      created_at: number;
    }[];
    return rows.map((r) => ({
      workspace: r.workspace,
      id: r.id,
      blobKey: r.blob_key,
      contentType: r.content_type,
      hint: r.hint,
      sizeBytes: Number(r.size_bytes),
      sha256: r.sha256,
      createdAt: Number(r.created_at),
    }));
  }

  upsertRecordBlobMeta(meta: RecordBlobMeta): boolean {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO record_blobs (workspace, id, blob_key, content_type, hint, size_bytes, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        meta.workspace,
        meta.id,
        meta.blobKey,
        meta.contentType,
        meta.hint,
        meta.sizeBytes,
        meta.sha256,
        meta.createdAt,
      );
    return Number(info.changes) > 0;
  }

  // ── Amalgative Record scoped external portal links (§8 / link.ts) ─────────
  createRecordPortalLink(link: Omit<RecordPortalLinkRecord, "openCount" | "lastOpenedAt">): void {
    this.db
      .prepare(
        `INSERT INTO record_portal_links (id, workspace, job, binding, token_hash, expires, revoked, created, open_count, last_opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)`,
      )
      .run(link.id, link.workspace, link.job, link.binding, link.tokenHash, link.expires, link.revoked, link.created);
  }

  findRecordPortalLinkByHash(tokenHash: string): RecordPortalLinkRecord | null {
    const r = this.db
      .prepare(
        `SELECT id, workspace, job, binding, token_hash, expires, revoked, created, open_count, last_opened_at
         FROM record_portal_links WHERE token_hash = ?`,
      )
      .get(tokenHash) as
      | {
          id: string;
          workspace: string;
          job: string;
          binding: string;
          token_hash: string;
          expires: string;
          revoked: string | null;
          created: string;
          open_count: number;
          last_opened_at: number | null;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      workspace: r.workspace,
      job: r.job,
      binding: r.binding,
      tokenHash: r.token_hash,
      expires: r.expires,
      revoked: r.revoked,
      created: r.created,
      openCount: Number(r.open_count),
      lastOpenedAt: r.last_opened_at === null ? null : Number(r.last_opened_at),
    };
  }

  listRecordPortalLinks(workspace?: string): RecordPortalLinkRecord[] {
    const sql = workspace !== undefined
      ? `SELECT id, workspace, job, binding, token_hash, expires, revoked, created, open_count, last_opened_at
         FROM record_portal_links WHERE workspace = ? ORDER BY created DESC, id DESC`
      : `SELECT id, workspace, job, binding, token_hash, expires, revoked, created, open_count, last_opened_at
         FROM record_portal_links ORDER BY created DESC, id DESC`;
    const rows = (workspace !== undefined ? this.db.prepare(sql).all(workspace) : this.db.prepare(sql).all()) as {
      id: string;
      workspace: string;
      job: string;
      binding: string;
      token_hash: string;
      expires: string;
      revoked: string | null;
      created: string;
      open_count: number;
      last_opened_at: number | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      workspace: r.workspace,
      job: r.job,
      binding: r.binding,
      tokenHash: r.token_hash,
      expires: r.expires,
      revoked: r.revoked,
      created: r.created,
      openCount: Number(r.open_count),
      lastOpenedAt: r.last_opened_at === null ? null : Number(r.last_opened_at),
    }));
  }

  revokeRecordPortalLink(workspace: string, id: string, revokedDate: string): boolean {
    const info = this.db
      .prepare("UPDATE record_portal_links SET revoked = COALESCE(revoked, ?) WHERE workspace = ? AND id = ?")
      .run(revokedDate, workspace, id);
    return Number(info.changes) > 0;
  }

  recordRecordPortalOpen(id: string, atMs = Date.now()): void {
    this.db
      .prepare("UPDATE record_portal_links SET open_count = open_count + 1, last_opened_at = ? WHERE id = ?")
      .run(atMs, id);
  }

  async close(): Promise<void> {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;");
    } catch {
      /* ignore if read-only or already closing */
    }
    this.db.close();
  }
}

type WebhookDbRow = {
  id: string;
  url: string;
  secret: string;
  events: string;
  enabled: number;
  created_at: number;
  last_delivery_at: number | null;
  last_status: number | null;
  last_error: string | null;
};

function webhookFromRow(r: WebhookDbRow): WebhookRecord {
  let events: string[] = [];
  try {
    const parsed = JSON.parse(r.events);
    if (Array.isArray(parsed)) events = parsed.filter((x): x is string => typeof x === "string");
  } catch {
    events = [];
  }
  return {
    id: r.id,
    url: r.url,
    secret: r.secret,
    events,
    enabled: r.enabled !== 0,
    createdAt: r.created_at,
    lastDeliveryAt: r.last_delivery_at,
    lastStatus: r.last_status,
    lastError: r.last_error,
  };
}

type AuthChallengeDbRow = {
  id: string;
  email: string;
  code_hash: string;
  magic_hash: string;
  created_at: number;
  expires_at: number;
  attempts_left: number;
  consumed_at: number | null;
};

type AuthSessionDbRow = {
  id: string;
  identity: string;
  name: string;
  provider: string;
  token_hash: string;
  created_at: number;
  expires_at: number;
  last_seen: number;
  revoked_at: number | null;
};

function authChallengeFromRow(r: AuthChallengeDbRow): AuthChallengeRow {
  return {
    id: r.id,
    email: r.email,
    codeHash: r.code_hash,
    magicHash: r.magic_hash,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    attemptsLeft: r.attempts_left,
    consumedAt: r.consumed_at,
  };
}

function authSessionFromRow(r: AuthSessionDbRow): AuthSessionRow {
  return {
    id: r.id,
    identity: r.identity,
    name: r.name,
    provider: r.provider === "oidc" ? "oidc" : "email",
    tokenHash: r.token_hash,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastSeen: r.last_seen,
    revokedAt: r.revoked_at,
  };
}

/** ⚠ A row that will not parse is NO link, which refuses. Never a partial one. */
function parseLink(raw: string): PublishedLink | null {
  try {
    return PublishedLinkSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/* ── Huddle row shapes ─────────────────────────────────────────────────────── */

type HuddleRow = {
  id: string; title: string; host: string; host_key_hash: string; mode: string; open_role: string;
  code_hash: string; code_lookup: string; password_hash: string | null; state: string; round: number;
  retention_days: number | null; purge_at: number | null; created_at: number; updated_at: number;
  require_verification: number;
};

type HuddleDocRow = {
  huddle_id: string; doc_id: string; name: string; pdf_hash: string; bytes: number; pages: number | null;
  status: string; position: number; added_by: string; added_at: number;
};

/**
 * ⚠ Optional fields are OMITTED when NULL, not set to `undefined` — so a record read
 * back from SQLite is deep-equal to the one the memory store returns for the same
 * write. The contract test compares them, and a stray `undefined` key would fail it
 * for a difference nobody could see.
 */
function huddleFromRow(r: HuddleRow): HuddleRecord {
  return {
    id: r.id, title: r.title, host: r.host, hostKeyHash: r.host_key_hash,
    mode: r.mode as HuddleRecord["mode"], openRole: r.open_role as HuddleRecord["openRole"],
    codeHash: r.code_hash, codeLookup: r.code_lookup,
    ...(r.password_hash === null ? {} : { passwordHash: r.password_hash }),
    state: r.state as HuddleRecord["state"], round: r.round, retentionDays: r.retention_days,
    ...(r.purge_at === null ? {} : { purgeAt: r.purge_at }),
    ...(r.require_verification ? { requireVerification: true } : {}),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/* ── Plan Room row shapes ──────────────────────────────────────────────────── */

type PlanroomRow = {
  id: string; title: string; host: string; host_key_hash: string; mode: string; open_role: string; code_hash: string;
  code_lookup: string; password_hash: string | null; state: string; lock_mode: string; retention_days: number | null;
  stale_days: number; created_at: number; updated_at: number; deleted_at: number | null;
};
type PlanroomFileRow = {
  planroom_id: string; file_id: string; folder: string; name: string; name_key: string; position: number; current_version: number;
  added_by: string; added_at: number; checkout_holder: string | null; checkout_since: number | null; checkout_mode: string | null;
  checkout_note: string | null;
};
type PlanroomVersionRow = {
  planroom_id: string; file_id: string; version: number; pdf_hash: string; bytes: number; author: string; at: number;
  note: string | null; removed_at: number | null;
};
type MarkupSetRow = {
  id: string; planroom_id: string; file_id: string; version: number; name: string; huddle_id: string; round: number;
  doc_id: string; markups: number; at: number;
};

/* ⚠ Optional fields OMITTED when NULL — `huddleFromRow`'s rule, so both backends deep-equal. */
function planroomFromRow(r: PlanroomRow): PlanroomRecord {
  return {
    id: r.id, title: r.title, host: r.host, hostKeyHash: r.host_key_hash, mode: r.mode as PlanroomRecord["mode"],
    openRole: r.open_role as PlanroomRecord["openRole"], codeHash: r.code_hash, codeLookup: r.code_lookup,
    ...(r.password_hash === null ? {} : { passwordHash: r.password_hash }),
    state: r.state as PlanroomRecord["state"], lockMode: r.lock_mode as PlanroomRecord["lockMode"],
    retentionDays: r.retention_days, staleDays: r.stale_days, createdAt: r.created_at, updatedAt: r.updated_at,
    ...(r.deleted_at === null ? {} : { deletedAt: r.deleted_at }),
  };
}
function fileFromRow(r: PlanroomFileRow): PlanroomFileRecord {
  const checkout: CheckoutRecord | undefined = r.checkout_holder === null ? undefined : {
    holder: r.checkout_holder, since: r.checkout_since!, mode: r.checkout_mode as CheckoutRecord["mode"],
    ...(r.checkout_note === null ? {} : { note: r.checkout_note }),
  };
  return {
    planroomId: r.planroom_id, fileId: r.file_id, folder: r.folder, name: r.name, position: r.position,
    currentVersion: r.current_version, addedBy: r.added_by, addedAt: r.added_at, ...(checkout ? { checkout } : {}),
  };
}
function versionFromRow(r: PlanroomVersionRow): PlanroomVersionRecord {
  return {
    planroomId: r.planroom_id, fileId: r.file_id, version: r.version, pdfHash: r.pdf_hash, bytes: r.bytes, author: r.author, at: r.at,
    ...(r.note === null ? {} : { note: r.note }), ...(r.removed_at === null ? {} : { removedAt: r.removed_at }),
  };
}
function markupSetFromRow(r: MarkupSetRow): PlanroomMarkupSetRecord {
  return {
    id: r.id, planroomId: r.planroom_id, fileId: r.file_id, version: r.version, name: r.name, huddleId: r.huddle_id,
    round: r.round, docId: r.doc_id, markups: r.markups, at: r.at,
  };
}

type ChatRow = {
  id: string;
  room_id: string;
  sender: string;
  sender_name: string;
  body: string;
  at: number;
  reply_to: string | null;
  doc_id: string | null;
  page: number | null;
};

function chatFromRow(r: ChatRow): ChatMessage {
  return {
    id: r.id,
    room: r.room_id,
    sender: r.sender,
    senderName: r.sender_name,
    body: r.body,
    at: r.at,
    ...(r.reply_to !== null ? { replyTo: r.reply_to } : {}),
    ...(r.doc_id !== null ? { docId: r.doc_id } : {}),
    ...(r.page !== null ? { page: r.page } : {}),
  };
}

type DraftSpaceRow = {
  id: string;
  title: string;
  host: string;
  host_key_hash: string;
  mode: string;
  open_role: string;
  code_hash: string;
  code_lookup: string;
  password_hash: string | null;
  state: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

type DraftDrawingRow = {
  space_id: string;
  drawing_id: string;
  name: string;
  room_id: string;
  created_by: string;
  created_at: number;
};

type DraftAssetRow = {
  space_id: string;
  asset_id: string;
  name: string;
  content_type: string;
  sha256: string;
  bytes: number;
  uploaded_by: string;
  uploaded_at: number;
};

function draftSpaceFromRow(r: DraftSpaceRow): DraftSpaceRecord {
  return {
    id: r.id,
    title: r.title,
    host: r.host,
    hostKeyHash: r.host_key_hash,
    mode: r.mode as DraftSpaceRecord["mode"],
    openRole: r.open_role as DraftSpaceRecord["openRole"],
    codeHash: r.code_hash,
    codeLookup: r.code_lookup,
    ...(r.password_hash === null ? {} : { passwordHash: r.password_hash }),
    state: r.state as DraftSpaceRecord["state"],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.deleted_at === null ? {} : { deletedAt: r.deleted_at }),
  };
}

function draftDrawingFromRow(r: DraftDrawingRow): DraftSpaceDrawingRecord {
  return {
    spaceId: r.space_id,
    drawingId: r.drawing_id,
    name: r.name,
    roomId: r.room_id,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

function draftAssetFromRow(r: DraftAssetRow): DraftSpaceAssetRecord {
  return {
    spaceId: r.space_id,
    assetId: r.asset_id,
    name: r.name,
    contentType: r.content_type,
    sha256: r.sha256,
    bytes: r.bytes,
    uploadedBy: r.uploaded_by,
    uploadedAt: r.uploaded_at,
  };
}

type MailAutoReplyDbRow = {
  owner_id: string;
  email: string;
  display_name: string;
  enabled: number;
  enabled_at: number;
  start_utc: number | null;
  end_utc: number | null;
  subject: string;
  body: string;
  cooldown_days: number;
  contacts_only: number;
  allowed_contacts: string;
  imap_host: string;
  imap_port: number;
  imap_tls: string;
  imap_user: string;
  imap_pass_enc: string | null;
  smtp_host: string;
  smtp_port: number;
  smtp_tls: string;
  smtp_user: string;
  smtp_pass_enc: string | null;
  last_poll_at: number | null;
  last_error: string | null;
  updated_at: number;
};

function mailAutoReplyFromRow(r: MailAutoReplyDbRow): MailAutoReplyRuleRecord {
  let allowedContacts: string[] = [];
  try {
    const parsed = JSON.parse(r.allowed_contacts);
    if (Array.isArray(parsed)) {
      allowedContacts = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    allowedContacts = [];
  }
  return {
    ownerId: r.owner_id,
    email: r.email,
    displayName: r.display_name,
    enabled: r.enabled !== 0,
    enabledAt: r.enabled_at,
    startUtc: r.start_utc,
    endUtc: r.end_utc,
    subject: r.subject,
    body: r.body,
    cooldownDays: r.cooldown_days,
    contactsOnly: r.contacts_only !== 0,
    allowedContacts,
    imapHost: r.imap_host,
    imapPort: r.imap_port,
    imapTls: r.imap_tls === "starttls" ? "starttls" : "implicit",
    imapUser: r.imap_user,
    imapPassEnc: r.imap_pass_enc,
    smtpHost: r.smtp_host,
    smtpPort: r.smtp_port,
    smtpTls: r.smtp_tls === "starttls" ? "starttls" : "implicit",
    smtpUser: r.smtp_user,
    smtpPassEnc: r.smtp_pass_enc,
    lastPollAt: r.last_poll_at,
    lastError: r.last_error,
    updatedAt: r.updated_at,
  };
}
