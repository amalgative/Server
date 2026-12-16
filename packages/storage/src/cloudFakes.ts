/**
 * In-memory fakes for the CloudStore's injected clients. They implement the SAME
 * PgLike / RedisLike / S3Like interfaces the real drivers do, so the cloud code
 * path (CloudStore) is exercised end-to-end in tests and in the local smoke
 * harness without standing up Postgres/Redis/MinIO. They recognize only the
 * query shapes CloudStore actually issues — not a general SQL engine.
 */
import { createHash } from "node:crypto";
import type { BlobMeta } from "./blobs.ts";
import type { PgLike, RedisLike, S3Like } from "./cloud.ts";

export class FakePg implements PgLike {
  private readonly rooms = new Map<string, unknown>();
  private readonly permissions = new Map<string, string>();
  private readonly sheetHistory = new Map<string, { id: string; roomId: string; sheetId: string; entry: string; at: number }>();
  private readonly roomChat = new Map<string, { id: string; roomId: string; message: string; at: number }>();

  async query<T = unknown>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    const s = sql.trim();
    if (s.startsWith("CREATE TABLE") || s.startsWith("CREATE INDEX")) return { rows: [] };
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
    if (s.startsWith("INSERT INTO sheet_history")) {
      const id = String(params[0]);
      if (!this.sheetHistory.has(id)) {
        this.sheetHistory.set(id, {
          id,
          roomId: String(params[1]),
          sheetId: String(params[2]),
          entry: String(params[3]),
          at: Number(params[4]),
        });
      }
      return { rows: [] };
    }
    if (s.startsWith("SELECT COUNT(*) AS n FROM sheet_history")) {
      const roomId = String(params[0]);
      const sheetId = params.length > 1 ? String(params[1]) : null;
      const n = [...this.sheetHistory.values()].filter((r) => r.roomId === roomId && (sheetId === null || r.sheetId === sheetId)).length;
      return { rows: [{ n }] as T[] };
    }
    if (s.startsWith("SELECT entry FROM sheet_history")) {
      const roomId = String(params[0]);
      let idx = 1;
      const hasSheet = s.includes("sheet_id = $");
      const sheetId = hasSheet ? String(params[idx++]) : null;
      const hasBefore = s.includes("at < $");
      const before = hasBefore ? Number(params[idx++]) : null;
      const limit = Number(params[idx]!);
      const list = [...this.sheetHistory.values()]
        .filter((r) => r.roomId === roomId && (sheetId === null || r.sheetId === sheetId) && (before === null || r.at < before))
        .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, limit)
        .map((r) => ({ entry: r.entry }));
      return { rows: list as T[] };
    }
    if (s.startsWith("INSERT INTO room_chat")) {
      const id = String(params[0]);
      if (!this.roomChat.has(id)) {
        this.roomChat.set(id, {
          id,
          roomId: String(params[1]),
          message: String(params[2]),
          at: Number(params[3]),
        });
      }
      return { rows: [] };
    }
    if (s.startsWith("SELECT message FROM room_chat")) {
      const roomId = String(params[0]);
      const hasBefore = s.includes("at < $");
      const before = hasBefore ? Number(params[1]) : null;
      const limit = Number(params[hasBefore ? 2 : 1]!);
      const list = [...this.roomChat.values()]
        .filter((r) => r.roomId === roomId && (before === null || r.at < before))
        .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, limit)
        .map((r) => ({ message: r.message }));
      return { rows: list as T[] };
    }
    if (s.startsWith("DELETE FROM room_chat")) {
      const roomId = String(params[0]);
      for (const [k, v] of this.roomChat) {
        if (v.roomId === roomId) this.roomChat.delete(k);
      }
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
  private readonly objs = new Map<string, { bytes: Uint8Array; meta: BlobMeta }>();
  async put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void> {
    const copy = new Uint8Array(bytes);
    const meta: BlobMeta = {
      size: copy.byteLength,
      etag: createHash("sha256").update(copy).digest("hex"),
      ...(opts?.contentType ? { contentType: opts.contentType } : {}),
    };
    this.objs.set(key, { bytes: copy, meta });
  }
  async get(key: string): Promise<Uint8Array | null> {
    const entry = this.objs.get(key);
    return entry ? new Uint8Array(entry.bytes) : null;
  }
  async head(key: string): Promise<BlobMeta | null> {
    const entry = this.objs.get(key);
    return entry ? { ...entry.meta } : null;
  }
  async delete(key: string): Promise<boolean> {
    return this.objs.delete(key);
  }
}
