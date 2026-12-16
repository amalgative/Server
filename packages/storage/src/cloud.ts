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
import type { MarkupOp, RoomSnapshot } from "@amalgative/protocol";
import type { RoomStore } from "./store.ts";
import { PgPermissionStore, type PermissionStore } from "./permissions.ts";
import type { WorkspacePermissions } from "@amalgative/protocol";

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
/** Object storage put/get. */
export interface S3Like {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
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

export class CloudStore implements RoomStore, PermissionStore {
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
  async close(): Promise<void> {}

  private logKey(roomId: string): string {
    return `room:oplog:${roomId}`;
  }
}
