/**
 * Real cloud-driver wiring for the CloudStore's injected client interfaces.
 * Drivers (`pg`, `ioredis`, `@aws-sdk/client-s3`) are OPTIONAL peer deps — they
 * are dynamically imported only when DATABASE_URL is configured, so the package
 * installs + runs (with fakes) without them. `npm i pg ioredis @aws-sdk/client-s3`
 * in this app to enable the real path.
 */
import type { PgLike, RedisLike, S3Like } from "@amalgative/storage";
import type { SessionConfig } from "./config.ts";

export interface CloudDrivers {
  pg: PgLike;
  redis: RedisLike;
  s3: S3Like;
  close(): Promise<void>;
}

/** Build real drivers from config. Throws a clear error if a driver is missing. */
export async function makeRealDrivers(config: SessionConfig): Promise<CloudDrivers> {
  const need = (name: string, e: unknown): never => {
    throw new Error(`cloud driver "${name}" not installed (${(e as Error).message}). Run: npm i pg ioredis @aws-sdk/client-s3`);
  };

  // Non-literal specifiers: these are OPTIONAL peer deps, so we import them
  // opaquely (tsc must not try to resolve their types at build time).
  const pgSpec = "pg";
  const redisSpec = "ioredis";
  const s3Spec = "@aws-sdk/client-s3";
  const pgMod = await import(pgSpec).catch((e) => need("pg", e));
  const redisMod = await import(redisSpec).catch((e) => need("ioredis", e));
  const s3Mod = await import(s3Spec).catch((e) => need("@aws-sdk/client-s3", e));

  // ── Postgres ──
  const Pool = (pgMod as { default?: { Pool: new (o: unknown) => unknown }; Pool?: new (o: unknown) => unknown }).Pool
    ?? (pgMod as { default: { Pool: new (o: unknown) => unknown } }).default.Pool;
  const pool = new Pool({ connectionString: config.databaseUrl }) as {
    query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
    end(): Promise<void>;
  };
  const pg: PgLike = { query: (sql, params) => pool.query(sql, params) as Promise<{ rows: never[] }> };

  // ── Redis ──
  const Redis = (redisMod as { default: new (u: string) => unknown }).default;
  const redisClient = new Redis(config.redisUrl) as {
    rpush(k: string, v: string): Promise<number>;
    lrange(k: string, a: number, b: number): Promise<string[]>;
    set(k: string, v: string): Promise<unknown>;
    get(k: string): Promise<string | null>;
    del(k: string): Promise<unknown>;
    quit(): Promise<unknown>;
  };
  const redis: RedisLike = {
    rpush: async (k, v) => void (await redisClient.rpush(k, v)),
    lrange: (k, a, b) => redisClient.lrange(k, a, b),
    set: async (k, v) => void (await redisClient.set(k, v)),
    get: (k) => redisClient.get(k),
    del: async (k) => void (await redisClient.del(k)),
  };

  // ── S3 ──
  const s3api = s3Mod as {
    S3Client: new (o: unknown) => unknown;
    PutObjectCommand: new (o: unknown) => unknown;
    GetObjectCommand: new (o: unknown) => unknown;
  };
  const client = new s3api.S3Client(
    config.s3Endpoint ? { endpoint: config.s3Endpoint, forcePathStyle: true } : {},
  ) as { send(cmd: unknown): Promise<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }> };
  const s3: S3Like = {
    put: async (key, bytes) => {
      await client.send(new s3api.PutObjectCommand({ Bucket: config.s3Bucket, Key: key, Body: bytes }));
    },
    get: async (key) => {
      try {
        const out = await client.send(new s3api.GetObjectCommand({ Bucket: config.s3Bucket, Key: key }));
        return out.Body ? await out.Body.transformToByteArray() : null;
      } catch {
        return null;
      }
    },
  };

  return { pg, redis, s3, close: () => pool.end() };
}
