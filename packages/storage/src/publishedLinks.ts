/**
 * Where published links live — `amalgative_manage` `spec.md` §14.3,
 * `docs/hosting.md` §2.7.
 *
 * ⚠ **Looked up by the HASH of the token, never by the token.** The caller hashes
 * what it was given and asks for that; nothing here ever holds the secret. See
 * `publishedLink.ts` for why the secret is not stored at all.
 *
 * ⚠ **Per WORKSPACE, like the permission model, and for the same reason**: a link
 * is authored by a workspace and read by somebody with no account at all, so it
 * cannot hang off a room — there is no room in the request.
 */

import { createHash } from "node:crypto";
import {
  PublishedLinkSchema,
  PublishedArtifactSchema,
  type LinkCapability,
  type PublishedLink,
  type PublishedArtifact,
} from "@amalgative/protocol";

export interface PublishedLinkStore {
  /** By token hash. `null` when nothing matches — the same answer a revoked one gets. */
  findByTokenHash(tokenHash: string): Promise<PublishedLink | null>;
  /** Everything a workspace has published, for §14.3's list with access counts. */
  listLinks(workspaceId: string): Promise<PublishedLink[]>;
  saveLink(link: PublishedLink): Promise<void>;
  /**
   * Record one successful use.
   *
   * ⚠ **Separate from `saveLink` so a read path never writes a whole row.** An
   * access is a counter increment under concurrency; re-saving the link would make
   * two simultaneous readers lose one of each other's counts, and would let a stale
   * in-memory copy silently un-revoke a link.
   */
  recordAccess(id: string, at: number): Promise<void>;
  /** ⚠ Revocation is a STAMP, not a delete — §14.3 lists links, and a deleted one cannot be listed. */
  revokeLink(id: string, at: number): Promise<void>;
}

/**
 * How often one link may be used — `docs/hosting.md` §2.7's "rate-limited".
 *
 * ⚠ **Per LINK rather than per IP.** The thing being protected is the link: a
 * published programme behind a guessable password, hammered. An IP limit is
 * trivially spread across hosts and would also throttle a site office behind one
 * NAT, which is the ordinary case this feature exists for.
 *
 * ⚠ **The window is a plain counter reset on the hour, not a token bucket.** A
 * bucket is better and needs shared state across nodes to mean anything; this is
 * honest about being a per-process backstop. `docs/hosting.md` §2.7 wants a real
 * one before this is exposed publicly at scale, and that is recorded there.
 */
export interface RateLimit {
  /** Attempts allowed per window, per link. */
  perWindow: number;
  windowMs: number;
}

export const DEFAULT_LINK_RATE_LIMIT: RateLimit = { perWindow: 120, windowMs: 60_000 };

/** A per-process attempt counter. Returns false when the link is over its limit. */
export class LinkRateLimiter {
  private readonly limit: RateLimit;
  private readonly maxEntries: number;
  private readonly seen = new Map<string, { count: number; resetAt: number }>();

  constructor(limit: RateLimit = DEFAULT_LINK_RATE_LIMIT, maxEntries = 50_000) {
    this.limit = limit;
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.seen.size;
  }

  /**
   * ⚠ **Counted on the TOKEN HASH, not on the resolved link id**, so an attacker
   * guessing tokens is limited too. Counting on the link would mean an unknown
   * token had nothing to count against — an unlimited guessing surface, which is
   * the one this limiter exists for.
   */
  allow(tokenHash: string, now: number): boolean {
    const entry = this.seen.get(tokenHash);
    if (!entry || entry.resetAt <= now) {
      if (!entry && this.seen.size >= this.maxEntries) {
        this.sweep(now);
        while (this.seen.size >= this.maxEntries) {
          const oldest = this.seen.keys().next();
          if (oldest.done) break;
          this.seen.delete(oldest.value);
        }
      }
      this.seen.set(tokenHash, { count: 1, resetAt: now + this.limit.windowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit.perWindow;
  }

  /** Drop expired windows. Called on a timer by a host; safe to skip. */
  sweep(now: number): void {
    for (const [key, entry] of this.seen) if (entry.resetAt <= now) this.seen.delete(key);
  }
}

/** In-memory — tests, and any host without a durable store. */
export class MemoryPublishedLinkStore implements PublishedLinkStore {
  private readonly byId = new Map<string, PublishedLink>();

  async findByTokenHash(tokenHash: string): Promise<PublishedLink | null> {
    for (const link of this.byId.values()) if (link.tokenHash === tokenHash) return link;
    return null;
  }
  async listLinks(workspaceId: string): Promise<PublishedLink[]> {
    return [...this.byId.values()].filter((l) => l.workspaceId === workspaceId);
  }
  async saveLink(link: PublishedLink): Promise<void> {
    this.byId.set(link.id, PublishedLinkSchema.parse(link));
  }
  async recordAccess(id: string, _at: number): Promise<void> {
    const link = this.byId.get(id);
    if (link) this.byId.set(id, { ...link, accessCount: link.accessCount + 1 });
  }
  async revokeLink(id: string, at: number): Promise<void> {
    const link = this.byId.get(id);
    // ⚠ First revocation wins: re-revoking must not move the stamp, or "when did
    // this stop working" gets a different answer every time somebody clicks.
    if (link && link.revokedAt === undefined) this.byId.set(id, { ...link, revokedAt: at });
  }
}

/**
 * The capabilities a host actually serves today — `/p/`, `/d/` (Huddle downloads) and `/s/`
 * (Plan Room shares), each route refusing the others' tokens. Everything else is minted and
 * refused. ⚠ It still read `["viewSheet"]` after `/d/` shipped; corrected with `/s/`.
 */
export const SERVED_CAPABILITIES: readonly LinkCapability[] = ["viewSheet", "downloadArtifact", "shareFile"];

// ── The artifact a link serves ──────────────────────────────────────────────

/**
 * Where the frozen export lives — the user's 2026-07-31 decision that a published
 * link serves a **static export, frozen at mint**. See
 * `@amalgative/protocol`'s `publishedLink.ts` for why static, and for what a link
 * therefore does and does not carry.
 *
 * ⚠ **A separate store from the links themselves, and not merely for tidiness.**
 * §14.3 lists every link with its access count, and an artifact is megabytes: one
 * table would make the LISTING pay for the payload, on a page an admin opens to
 * revoke something. The link row is metadata; the bytes are fetched only when one
 * is actually served.
 */
export interface PublishedArtifactStore {
  putArtifact(meta: PublishedArtifact, bytes: Uint8Array): Promise<void>;
  /** `null` when there is nothing to serve — including when what is there is corrupt. */
  getArtifact(linkId: string): Promise<{ meta: PublishedArtifact; bytes: Uint8Array } | null>;
  /** ⚠ Called when a link is revoked — see `MemoryPublishedArtifactStore`. */
  deleteArtifact(linkId: string): Promise<void>;
}

/**
 * ⚠ **A stored artifact is verified against its own hash on the way out**, and a
 * mismatch reads as *nothing to serve* rather than as bytes.
 *
 * A truncated blob column or a half-written file would otherwise be served as a
 * valid response with a `content-length` that disagrees with it — a broken
 * download the reader cannot distinguish from a broken programme, and the one
 * failure mode where saying nothing is better than saying something.
 */
export function artifactIsIntact(meta: PublishedArtifact, bytes: Uint8Array): boolean {
  if (bytes.byteLength !== meta.byteLength) return false;
  return createHash("sha256").update(bytes).digest("hex") === meta.sha256;
}

/** In-memory — tests, and any host without a durable store. */
export class MemoryPublishedArtifactStore implements PublishedArtifactStore {
  private readonly byLink = new Map<string, { meta: PublishedArtifact; bytes: Uint8Array }>();

  async putArtifact(meta: PublishedArtifact, bytes: Uint8Array): Promise<void> {
    // ⚠ Parsed on the way IN as well as out: the metadata arrives from a mint
    // request, and the content-type allow-list is the thing standing between a
    // client's bytes and this origin.
    this.byLink.set(meta.linkId, { meta: PublishedArtifactSchema.parse(meta), bytes });
  }

  async getArtifact(linkId: string): Promise<{ meta: PublishedArtifact; bytes: Uint8Array } | null> {
    const found = this.byLink.get(linkId);
    if (!found) return null;
    return artifactIsIntact(found.meta, found.bytes) ? found : null;
  }

  /**
   * ⚠ **Revoking a link DROPS its bytes**, and that is deliberate rather than
   * housekeeping. A revoked link can never be served again, so what remains is a
   * copy of a programme somebody has explicitly withdrawn, sitting in a store whose
   * whole point is to be reachable without an account. The link ROW survives —
   * §14.3 lists links and their access counts, and revocation is a stamp — but the
   * payload does not. ⚠ The cost, and it is the right way round: an accidental
   * revocation means re-publishing, not un-revoking.
   */
  async deleteArtifact(linkId: string): Promise<void> {
    this.byLink.delete(linkId);
  }
}
