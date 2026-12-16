/**
 * Pluggable content/keyed blob storage interface for PDFs, snapshots, and XREF
 * assets. Allows self-hosted SQLite blobs, local-disk stores, or private S3/R2
 * offload adapters to share one Apache-2.0 storage contract.
 */
import { createHash } from "node:crypto";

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
