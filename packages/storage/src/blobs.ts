/**
 * Pluggable content/keyed blob storage interface for PDFs, snapshots, and XREF
 * assets. Allows self-hosted SQLite blobs, local-disk stores, or private S3/R2
 * offload adapters to share one Apache-2.0 storage contract.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export interface BlobMeta {
  size: number;
  contentType?: string;
  etag?: string;
}

export interface BlobStore {
  put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  head(key: string): Promise<BlobMeta | null>;
  delete(key: string): Promise<boolean>;
  presignGet?(
    key: string,
    opts?: { ttlSeconds?: number; filename?: string; contentType?: string },
  ): Promise<string | null>;
}

/** Minimal S3-compatible shape accepted by `blobStoreFromS3`. */
export interface S3CompatibleBlobTarget {
  put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  head?(key: string): Promise<BlobMeta | null>;
  delete?(key: string): Promise<boolean>;
  presignGet?(
    key: string,
    opts?: { ttlSeconds?: number; filename?: string; contentType?: string },
  ): Promise<string | null>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** In-memory `BlobStore` implementation for tests and ephemeral hosts. */
export class MemoryBlobStore implements BlobStore {
  private readonly items = new Map<string, { bytes: Uint8Array; meta: BlobMeta }>();

  async put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void> {
    const copy = new Uint8Array(bytes);
    const meta: BlobMeta = {
      size: copy.byteLength,
      etag: sha256Hex(copy),
      ...(opts?.contentType ? { contentType: opts.contentType } : {}),
    };
    this.items.set(key, { bytes: copy, meta });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const item = this.items.get(key);
    return item ? new Uint8Array(item.bytes) : null;
  }

  async head(key: string): Promise<BlobMeta | null> {
    const item = this.items.get(key);
    return item ? { ...item.meta } : null;
  }

  async delete(key: string): Promise<boolean> {
    return this.items.delete(key);
  }
}

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

/**
 * Local content-hashed filesystem `BlobStore` for self-hosted `AMED_BLOB_DIR`.
 * Uses 2-char SHA-256 fanout subdirectories and atomic temp-file renames, with
 * synchronous methods so SQLite transactions can coordinate metadata safely.
 */
export class DiskBlobStore implements BlobStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    mkdirSync(rootDir, { recursive: true });
  }

  private pathForKey(key: string): { dir: string; file: string } {
    const hash = createHash("sha256").update(key, "utf8").digest("hex");
    const dir = join(this.rootDir, hash.slice(0, 2));
    return { dir, file: join(dir, `${hash}.blob`) };
  }

  putSync(key: string, bytes: Uint8Array): void {
    const { dir, file } = this.pathForKey(key);
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, file);
  }

  getSync(key: string): Uint8Array | null {
    const { file } = this.pathForKey(key);
    try {
      return new Uint8Array(readFileSync(file));
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  headSync(key: string): BlobMeta | null {
    const { file } = this.pathForKey(key);
    try {
      const st = statSync(file);
      const data = readFileSync(file);
      return { size: st.size, etag: sha256Hex(data) };
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  }

  deleteSync(key: string): boolean {
    const { file } = this.pathForKey(key);
    try {
      unlinkSync(file);
      return true;
    } catch (err) {
      if (isEnoent(err)) return false;
      throw err;
    }
  }

  listFilesSync(): Array<{
    relPath: string;
    fullPath: string;
    hash: string | null;
    isTemp: boolean;
    bytes: number;
    mtimeMs: number;
  }> {
    const out: Array<{
      relPath: string;
      fullPath: string;
      hash: string | null;
      isTemp: boolean;
      bytes: number;
      mtimeMs: number;
    }> = [];
    const stack = [this.rootDir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true });
      } catch (err) {
        if (isEnoent(err)) continue;
        throw err;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const fullPath = join(cur, ent.name);
        if (ent.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (!ent.isFile()) continue;
        const st = statSync(fullPath);
        const relPath = relative(this.rootDir, fullPath).replace(/\\/g, "/");
        const blobMatch = /^([0-9a-f]{64})\.blob$/i.exec(ent.name);
        const isTemp = ent.name.endsWith(".tmp");
        out.push({
          relPath,
          fullPath,
          hash: blobMatch ? blobMatch[1]!.toLowerCase() : null,
          isTemp,
          bytes: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
    return out;
  }

  async put(key: string, bytes: Uint8Array, _opts?: { contentType?: string }): Promise<void> {
    this.putSync(key, bytes);
  }

  async get(key: string): Promise<Uint8Array | null> {
    return this.getSync(key);
  }

  async head(key: string): Promise<BlobMeta | null> {
    return this.headSync(key);
  }

  async delete(key: string): Promise<boolean> {
    return this.deleteSync(key);
  }
}

/**
 * Wrap any `S3Like` client as a full `BlobStore`, filling in `head`/`delete`
 * when the underlying minimal driver omits optional methods.
 */
export function blobStoreFromS3(s3: S3CompatibleBlobTarget): BlobStore {
  const store: BlobStore = {
    put: (key, bytes, opts) => s3.put(key, bytes, opts),
    get: (key) => s3.get(key),
    async head(key) {
      if (typeof s3.head === "function") return s3.head(key);
      const bytes = await s3.get(key);
      return bytes ? { size: bytes.byteLength, etag: sha256Hex(bytes) } : null;
    },
    async delete(key) {
      if (typeof s3.delete === "function") return s3.delete(key);
      return false;
    },
  };
  if (typeof s3.presignGet === "function") {
    store.presignGet = (key, opts) => s3.presignGet!(key, opts);
  }
  return store;
}
