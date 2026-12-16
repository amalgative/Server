/**
 * In-memory fakes for the CloudStore's injected clients. They implement the SAME
 * PgLike / RedisLike / S3Like interfaces the real drivers do, so the cloud code
 * path (CloudStore) is exercised end-to-end in tests and in the local smoke
 * harness without standing up Postgres/Redis/MinIO. They recognize only the
 * query shapes CloudStore actually issues — not a general SQL engine.
 */
import type { PgLike, RedisLike, S3Like } from "./cloud.ts";

export class FakePg implements PgLike {
  private readonly rooms = new Map<string, unknown>();
  private readonly permissions = new Map<string, string>();
  async query<T = unknown>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    const s = sql.trim();
    if (s.startsWith("CREATE TABLE")) return { rows: [] };
    if (s.startsWith("SELECT snapshot")) {
      const snap = this.rooms.get(String(params[0]));
      return { rows: snap ? ([{ snapshot: snap }] as T[]) : [] };
    }
    if (s.startsWith("INSERT INTO rooms")) {
      this.rooms.set(String(params[0]), JSON.parse(String(params[1])));
      return { rows: [] };
    }
    if (s.startsWith("SELECT model")) {
      const model = this.permissions.get(String(params[0]));
      // ⚠ Handed back as TEXT on purpose. A real JSONB column comes back parsed by
      // `pg`, a pooler or a driver in text mode does not, and `CloudStore` has to
      // survive both — a fake that only ever produced the easy shape would hide the
      // one that breaks in production.
      return { rows: model === undefined ? [] : ([{ model }] as T[]) };
    }
    if (s.startsWith("INSERT INTO workspace_permissions")) {
      this.permissions.set(String(params[0]), String(params[1]));
      return { rows: [] };
    }
    return { rows: [] };
  }
}

export class FakeRedis implements RedisLike {
  private readonly lists = new Map<string, string[]>();
  private readonly strings = new Map<string, string>();
  async rpush(key: string, value: string): Promise<void> {
    const l = this.lists.get(key) ?? [];
    l.push(value);
    this.lists.set(key, l);
  }
  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    const l = this.lists.get(key) ?? [];
    const end = stop < 0 ? l.length + stop + 1 : stop + 1;
    return l.slice(start, end);
  }
  async set(key: string, value: string): Promise<void> {
    this.strings.set(key, value);
  }
  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }
  async del(key: string): Promise<void> {
    this.lists.delete(key);
    this.strings.delete(key);
  }
}

export class FakeS3 implements S3Like {
  private readonly objs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objs.set(key, bytes);
  }
  async get(key: string): Promise<Uint8Array | null> {
    return this.objs.get(key) ?? null;
  }
}
