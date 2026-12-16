/**
 * Cloud RoomStore — Postgres (durable snapshots + tenants/seats), Redis (hot
 * op-log + room→session-server routing), S3 (PDF + snapshot blobs).
 *
 * To keep this package dependency-light and unit-testable, the adapter talks to
 * MINIMAL injected client interfaces (`PgLike` / `RedisLike` / `S3Like`) instead
 * of importing `pg`, `ioredis`, and `@aws-sdk/client-s3` directly. Wiring the
 * real drivers is a thin factory in the cloud app:
 *
 *   const pg = makePg(new Pool({ connectionString }))       // pg
 *   const redis = makeRedis(new Redis(url))                  // ioredis
 *   const s3 = makeS3(new S3Client({}), bucket)              // @aws-sdk/client-s3
 *   const store = new CloudStore({ pg, redis, s3 })
 *
 * The in-memory fakes in ./cloudFakes.ts implement these same interfaces so the
 * docker-compose smoke test can run the exact code path without real infra.
 */
import { HistoryEntrySchema, type ChatMessage, type HistoryEntry, type MarkupOp, type RoomSnapshot, type WorkspacePermissions } from "@amalgative/protocol";
import type { RoomStore } from "./store.ts";
import { PgPermissionStore, type PermissionStore } from "./permissions.ts";
import { DEFAULT_HISTORY_PAGE, type SheetHistoryStore } from "./sheetHistory.ts";
import { CHAT_PAGE_MAX, type ChatStore } from "./chat.ts";
import { blobStoreFromS3, type BlobMeta, type BlobStore } from "./blobs.ts";

/** Just the two SQL calls the store makes. */
export interface PgLike {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
/** A tiny slice of a Redis client (list + string ops). */
export interface RedisLike {
  rpush(key: string, value: string): Promise<void>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  set(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
}
/** Object storage put/get with optional metadata, delete, and presigned URLs. */
export interface S3Like {
  put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  head?(key: string): Promise<BlobMeta | null>;
  delete?(key: string): Promise<boolean>;
  presignGet?(
    key: string,
    opts?: { ttlSeconds?: number; filename?: string; contentType?: string },
  ): Promise<string | null>;
}

export interface CloudStoreDeps {
  pg: PgLike;
  redis: RedisLike;
  s3: S3Like;
}

const ROOM_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS rooms (
    room_id    TEXT PRIMARY KEY,
    snapshot   JSONB NOT NULL,
    clock      BIGINT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;

const SHEET_HISTORY_DDL = `
  CREATE TABLE IF NOT EXISTS sheet_history (
    id       TEXT PRIMARY KEY,
    room_id  TEXT NOT NULL,
    sheet_id TEXT NOT NULL,
    entry    JSONB NOT NULL,
    at       BIGINT NOT NULL
  )`;

const SHEET_HISTORY_IDX_DDL = `
  CREATE INDEX IF NOT EXISTS sheet_history_room_at ON sheet_history (room_id, at DESC)`;

const ROOM_CHAT_DDL = `
  CREATE TABLE IF NOT EXISTS room_chat (
    id      TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    message JSONB NOT NULL,
    at      BIGINT NOT NULL
  )`;

const ROOM_CHAT_IDX_DDL = `
  CREATE INDEX IF NOT EXISTS room_chat_room_at ON room_chat (room_id, at ASC)`;

export class CloudStore implements RoomStore, PermissionStore, SheetHistoryStore, ChatStore {
  private readonly pg: PgLike;
  private readonly redis: RedisLike;
  private readonly s3: S3Like;

  private readonly permissions: PgPermissionStore;

  constructor(deps: CloudStoreDeps) {
    this.pg = deps.pg;
    this.permissions = new PgPermissionStore(deps.pg);
    this.redis = deps.redis;
    this.s3 = deps.s3;
  }

  /** Run once at boot (idempotent). Real deploys also run tenants/seats DDL. */
  async migrate(): Promise<void> {
    await this.pg.query(ROOM_TABLE_DDL);
    await this.pg.query(SHEET_HISTORY_DDL);
    await this.pg.query(SHEET_HISTORY_IDX_DDL);
    await this.pg.query(ROOM_CHAT_DDL);
    await this.pg.query(ROOM_CHAT_IDX_DDL);
    await this.permissions.migrate();
  }

  // ── The authored permission model (D15(i)) ──────────────────────────────
  //
  // ⚠ Delegated to `PgPermissionStore`, which the CONTROL PLANE also uses with a
  // bare pg client — it needs the model and none of the rest of this. Two copies of
  // the same SQL is two things to migrate, and the one nobody remembers is the one
  // that silently reads an older shape.

  loadPermissions(workspaceId: string): Promise<WorkspacePermissions | null> {
    return this.permissions.loadPermissions(workspaceId);
  }

  savePermissions(model: WorkspacePermissions): Promise<void> {
    return this.permissions.savePermissions(model);
  }

  async loadSnapshot(roomId: string): Promise<RoomSnapshot | null> {
    const { rows } = await this.pg.query<{ snapshot: RoomSnapshot }>(
      "SELECT snapshot FROM rooms WHERE room_id = $1",
      [roomId],
    );
    return rows[0]?.snapshot ?? null;
  }

  async saveSnapshot(roomId: string, snapshot: RoomSnapshot): Promise<void> {
    await this.pg.query(
      `INSERT INTO rooms (room_id, snapshot, clock) VALUES ($1, $2, $3)
       ON CONFLICT (room_id) DO UPDATE SET snapshot = $2, clock = $3, updated_at = now()`,
      [roomId, JSON.stringify(snapshot), snapshot.clock],
    );
    // The Redis hot log is now superseded by the checkpoint.
    await this.redis.del(this.logKey(roomId));
  }

  async appendOps(roomId: string, ops: MarkupOp[], _clock: number): Promise<void> {
    for (const op of ops) await this.redis.rpush(this.logKey(roomId), JSON.stringify(op));
  }

  async opsSince(roomId: string, _since: number): Promise<MarkupOp[]> {
    // Redis holds the tail since the last checkpoint; callers combine with the
    // snapshot clock. (Full clock-indexed replay would use a sorted set.)
    const raw = await this.redis.lrange(this.logKey(roomId), 0, -1);
    return raw.map((s) => JSON.parse(s) as MarkupOp);
  }

  async putBlob(key: string, bytes: Uint8Array): Promise<void> {
    await this.s3.put(key, bytes);
  }
  async getBlob(key: string): Promise<Uint8Array | null> {
    return this.s3.get(key);
  }
  async headBlob(key: string): Promise<BlobMeta | null> {
    return this.asBlobStore().head(key);
  }
  async deleteBlob(key: string): Promise<boolean> {
    return this.asBlobStore().delete(key);
  }
  asBlobStore(): BlobStore {
    return blobStoreFromS3(this.s3);
  }

  // ── Append-only sheet history (SheetHistoryStore parity) ─────────────────
  async appendHistory(roomId: string, entries: readonly HistoryEntry[]): Promise<void> {
    for (const e of entries) {
      await this.pg.query(
        `INSERT INTO sheet_history (id, room_id, sheet_id, entry, at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING`,
        [e.id, roomId, e.sheetId, JSON.stringify(e), e.at],
      );
    }
  }

  async historyFor(
    roomId: string,
    opts?: { sheetId?: string; limit?: number; before?: number },
  ): Promise<{ entries: HistoryEntry[]; total: number; hasMore: boolean }> {
    const limit = Math.min(Math.max(1, opts?.limit ?? DEFAULT_HISTORY_PAGE), DEFAULT_HISTORY_PAGE);
    const { rows: countRows } = await this.pg.query<{ n: number | string }>(
      opts?.sheetId
        ? "SELECT COUNT(*) AS n FROM sheet_history WHERE room_id = $1 AND sheet_id = $2"
        : "SELECT COUNT(*) AS n FROM sheet_history WHERE room_id = $1",
      opts?.sheetId ? [roomId, opts.sheetId] : [roomId],
    );
    const total = Number(countRows[0]?.n ?? 0);

    const where = ["room_id = $1"];
    const params: unknown[] = [roomId];
    if (opts?.sheetId) {
      params.push(opts.sheetId);
      where.push(`sheet_id = $${params.length}`);
    }
    if (opts?.before !== undefined) {
      params.push(opts.before);
      where.push(`at < $${params.length}`);
    }
    params.push(limit + 1);
    const { rows } = await this.pg.query<{ entry: string | HistoryEntry }>(
      `SELECT entry FROM sheet_history WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const parsed: HistoryEntry[] = [];
    for (const r of rows) {
      try {
        const obj = typeof r.entry === "string" ? JSON.parse(r.entry) : r.entry;
        parsed.push(HistoryEntrySchema.parse(obj));
      } catch {
        /* ignore corrupt row */
      }
    }
    const hasMore = parsed.length > limit;
    return { entries: hasMore ? parsed.slice(0, limit) : parsed, total, hasMore };
  }

  // ── Persistent per-room chat (ChatStore parity) ──────────────────────────
  async appendChatMessage(msg: ChatMessage): Promise<void> {
    await this.pg.query(
      `INSERT INTO room_chat (id, room_id, message, at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [msg.id, msg.room, JSON.stringify(msg), msg.at],
    );
  }

  async listChatMessages(
    room: string,
    opts?: { before?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    const limit = Math.min(Math.max(1, opts?.limit ?? 50), CHAT_PAGE_MAX);
    const params: unknown[] = [room];
    const where = ["room_id = $1"];
    if (opts?.before !== undefined) {
      params.push(opts.before);
      where.push(`at < $${params.length}`);
    }
    params.push(limit + 1);
    const { rows } = await this.pg.query<{ message: string | ChatMessage }>(
      `SELECT message FROM room_chat WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    const decoded = rows.map((r) => (typeof r.message === "string" ? (JSON.parse(r.message) as ChatMessage) : r.message));
    const hasMore = decoded.length > limit;
    const page = hasMore ? decoded.slice(0, limit) : decoded;
    page.reverse(); // chronological oldest -> newest
    return { messages: page, hasMore };
  }

  async deleteRoomChat(room: string): Promise<void> {
    await this.pg.query("DELETE FROM room_chat WHERE room_id = $1", [room]);
  }

  async close(): Promise<void> {}

  private logKey(roomId: string): string {
    return `room:oplog:${roomId}`;
  }
}
