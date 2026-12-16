/**
 * Where a Plan Room lives on disk — `docs/PLANROOM.md` §2.1, §9 step 3.
 *
 * ⚠⚠ **A capability on the room store, on `HuddleStore`'s precedent**, for the same
 * reason: deleting a file must delete its markup ROOM and release its PDF BLOBS, both of
 * which the room store owns, in ONE transaction. `SqliteStore` and `MemoryStore`
 * implement it; `CloudStore` does not, which is 0.7.4 being self-hosted only.
 *
 * ## ⚠⚠ Blobs are content-addressed and shared WITH HUDDLES
 *
 * A version's PDF is `pdf/<sha256>` — the same key a Huddle document uses. A Huddle
 * started from a Plan Room (§64.4) names the version's blob without copying it, and two
 * files that happen to hold the same bytes hold one blob. So there is **one reference
 * count across both features** (`pdfReferencesNow` in each backend), and BOTH purges —
 * a Huddle's and a Plan Room's — use it. Before the Plan Room existed that count saw
 * Huddle documents only; left that way, purging a Huddle started from a Plan Room would
 * have deleted the drawing out from under the Plan Room.
 *
 * ## ⚠ Every mutation that decides on state it read is ONE synchronous transaction
 *
 * Huddle's rule (`sqlite.ts` `inTransaction`): the check and the write it decides must
 * see the same database with nothing else running between them. A check-in re-checks the
 * holder, an upload re-checks the name, a retention sweep counts references — each
 * inside the write, never before an `await`.
 *
 * ## What is never stored
 *
 * The code, the password, the host key and a share link's password are HASHES, made by
 * the caller (scrypt). A share link's TOKEN is not here at all: its hash lives in the
 * published-link table, which this store only reads (to pin versions) and deletes from
 * (with the file it points at).
 */

import type { LockMode, PlanroomInviteRole, PlanroomMode, PlanroomState } from "@amalgative/protocol";
import type { RoomStore } from "./store.ts";

export interface PlanroomRecord {
  id: string;
  title: string;
  /** The creator's identity, as declared. The host is whoever holds the host key. */
  host: string;
  hostKeyHash: string;
  mode: PlanroomMode;
  openRole: "view" | "markup";
  codeHash: string;
  /** A keyed hash of the code, UNIQUE — a join finds its Plan Room in one probe. */
  codeLookup: string;
  passwordHash?: string;
  state: PlanroomState;
  /** The default lock a check-out takes; a check-out may tighten it, never loosen it. */
  lockMode: LockMode;
  /** Days a version is kept after it is superseded; `null` = keep everything (the default). */
  retentionDays: number | null;
  /** Days after which a check-out is reported STALE (breakable, never broken). */
  staleDays: number;
  createdAt: number;
  updatedAt: number;
  /** On a tombstone: when it was deleted. */
  deletedAt?: number;
}

export interface CheckoutRecord {
  holder: string;
  since: number;
  /** The mode THIS check-out took — it keeps it even if the Plan Room's setting changes. */
  mode: LockMode;
  note?: string;
}

export interface PlanroomFileRecord {
  planroomId: string;
  /** Server-minted, never changed: it is the markup room's docId. */
  fileId: string;
  folder: string;
  name: string;
  position: number;
  currentVersion: number;
  addedBy: string;
  addedAt: number;
  checkout?: CheckoutRecord;
}

export interface PlanroomVersionRecord {
  planroomId: string;
  fileId: string;
  version: number;
  pdfHash: string;
  bytes: number;
  author: string;
  at: number;
  note?: string;
  /** Retention removed the BYTES at this time; the row is the history and stays. */
  removedAt?: number;
}

export interface PlanroomInviteRecord {
  planroomId: string;
  /** Lower-cased and trimmed — the identity key. */
  email: string;
  role: PlanroomInviteRole;
  invitedAt: number;
}

export interface PlanroomEventRecord {
  planroomId: string;
  at: number;
  who: string;
  what: string;
  detail?: string;
}

/** "This version was put in that Huddle as that document" (§64.4). Pins the version. */
export interface PlanroomReviewRecord {
  planroomId: string;
  fileId: string;
  version: number;
  huddleId: string;
  docId: string;
  at: number;
  by: string;
}

/** A finished Huddle round's markups, pinned to the exact version reviewed (§64.4). */
export interface PlanroomMarkupSetRecord {
  id: string;
  planroomId: string;
  fileId: string;
  version: number;
  name: string;
  huddleId: string;
  round: number;
  docId: string;
  /** How many markups the set holds — for "143 markups" without opening it. */
  markups: number;
  at: number;
}

/**
 * The Plan Room's side of a share link. ⚠ It is also the PIN that keeps the version from
 * retention while the link lives: `expiresAt` is copied from the link at mint (links do
 * not change expiry) and `revokedAt` is written when the link is revoked — AFTER the link
 * itself, so a crash between the two leaves a version kept too long, never a live link to
 * bytes that are gone.
 */
export interface PlanroomShareRecord {
  linkId: string;
  planroomId: string;
  fileId: string;
  version: number;
  /** scrypt — never the link table's unsalted SHA-256. Absent = no password. */
  passwordHash?: string;
  expiresAt?: number;
  revokedAt?: number;
}

/* ── results ──────────────────────────────────────────────────────────────── */

type Gone = { ok: false; reason: "gone" };
export type FolderResult = { ok: true } | Gone | { ok: false; reason: "exists" | "missing" | "no-parent" | "not-empty" | "into-itself" };
export type AddFileResult =
  | { ok: true; file: PlanroomFileRecord; version: PlanroomVersionRecord }
  | Gone
  | { ok: false; reason: "no-folder" | "name-taken" | "id-exists" };
export type PatchFileResult = { ok: true; file: PlanroomFileRecord } | Gone | { ok: false; reason: "missing" | "no-folder" | "name-taken" };
export type DeleteFileResult = { ok: true; released: string[] } | Gone | { ok: false; reason: "missing" } | { ok: false; reason: "checked-out"; checkout: CheckoutRecord };
export type CheckoutResult = { ok: true; file: PlanroomFileRecord } | Gone | { ok: false; reason: "missing" } | { ok: false; reason: "held"; checkout: CheckoutRecord };
export type CheckinResult =
  | { ok: true; file: PlanroomFileRecord; version: PlanroomVersionRecord | null }
  | Gone
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "not-holder"; checkout: CheckoutRecord | null };
export type ReleaseResult =
  | { ok: true; released: CheckoutRecord }
  | Gone
  | { ok: false; reason: "missing" | "not-held" }
  | { ok: false; reason: "not-holder"; checkout: CheckoutRecord };
export type PinResult = { ok: true } | Gone | { ok: false; reason: "missing" | "removed" };
export type MarkupSetResult = { ok: true; set: PlanroomMarkupSetRecord; created: boolean } | Gone | { ok: false; reason: "missing" };

export interface NewFile {
  planroomId: string;
  fileId: string;
  folder: string;
  name: string;
  addedBy: string;
  addedAt: number;
  pdfHash: string;
  bytes: number;
  note?: string;
}

export interface NewVersion {
  pdfHash: string;
  bytes: number;
  at: number;
  note?: string;
}

export interface PlanroomStore {
  createPlanroom(p: PlanroomRecord): Promise<void>;
  getPlanroom(id: string): Promise<PlanroomRecord | null>;
  /** ⚠ By the keyed hash of the code — never the code. */
  findPlanroomByCodeLookup(codeLookup: string): Promise<PlanroomRecord | null>;
  updatePlanroom(p: PlanroomRecord): Promise<void>;
  listPlanrooms(): Promise<PlanroomRecord[]>;

  /** Every folder path, sorted, the root `/` included. */
  listFolders(planroomId: string): Promise<string[]>;
  createFolder(planroomId: string, path: string, by: string, at: number): Promise<FolderResult>;
  /** Rename IS move: every folder and file under `from` moves to `to`, atomically. */
  moveFolder(planroomId: string, from: string, to: string): Promise<FolderResult>;
  /** ⚠ Only an empty folder — no subfolder, no file. The root cannot be deleted. */
  deleteFolder(planroomId: string, path: string): Promise<FolderResult>;

  /** A new file and its version 1 — blob, file row and version row in ONE transaction. */
  addFile(f: NewFile, pdf: Uint8Array): Promise<AddFileResult>;
  getFile(planroomId: string, fileId: string): Promise<PlanroomFileRecord | null>;
  /** Sorted by folder, then position. */
  listFiles(planroomId: string): Promise<PlanroomFileRecord[]>;
  patchFile(planroomId: string, fileId: string, patch: { name?: string; folder?: string; position?: number }): Promise<PatchFileResult>;
  /**
   * Delete a file: its versions, markup sets (and their blobs), reviews, share pins and
   * links, its markup room — and each PDF blob nothing else names. ⚠ Refused while it is
   * checked out, by anybody: undo or break the check-out first.
   */
  deleteFile(planroomId: string, fileId: string): Promise<DeleteFileResult>;

  /** Newest first. */
  listVersions(planroomId: string, fileId: string): Promise<PlanroomVersionRecord[]>;

  /** Take the lock — refused, naming the holder, if anyone holds it. */
  checkout(planroomId: string, fileId: string, c: CheckoutRecord): Promise<CheckoutResult>;
  /**
   * Publish new bytes and release, ATOMICALLY, only if `holder` holds the lock. Bytes
   * identical to the current version make NO version (a version means the drawing changed)
   * but still release.
   */
  checkin(planroomId: string, fileId: string, holder: string, v: NewVersion, pdf: Uint8Array): Promise<CheckinResult>;
  /** Release without publishing. `holder` given: only that holder may (undo). Absent: anyone's (break). */
  releaseCheckout(planroomId: string, fileId: string, holder?: string): Promise<ReleaseResult>;

  putPlanroomInvite(i: PlanroomInviteRecord): Promise<void>;
  removePlanroomInvite(planroomId: string, email: string): Promise<void>;
  listPlanroomInvites(planroomId: string): Promise<PlanroomInviteRecord[]>;

  appendPlanroomEvent(e: PlanroomEventRecord): Promise<void>;
  listPlanroomEvents(planroomId: string): Promise<PlanroomEventRecord[]>;

  /** Pin a version with a share — refused if the version is gone or its bytes were removed. */
  putShare(s: PlanroomShareRecord): Promise<PinResult>;
  getShare(linkId: string): Promise<PlanroomShareRecord | null>;
  revokeShare(linkId: string, at: number): Promise<void>;

  /** Record a review — refused if the version is gone or removed. Pins it. */
  putReview(r: PlanroomReviewRecord): Promise<PinResult>;
  listReviewsOfHuddle(huddleId: string): Promise<PlanroomReviewRecord[]>;
  listReviews(planroomId: string): Promise<PlanroomReviewRecord[]>;

  /**
   * Attach a markup set — its JSON blob and its row together. ⚠ Idempotent on
   * (huddle, round, doc): attaching the same finished round twice returns the first set
   * with `created: false`, so a retried hook cannot make two sets of one review.
   */
  addMarkupSet(m: PlanroomMarkupSetRecord, json: Uint8Array): Promise<MarkupSetResult>;
  listMarkupSets(planroomId: string): Promise<PlanroomMarkupSetRecord[]>;
  deleteMarkupSet(planroomId: string, id: string): Promise<boolean>;

  /** How many live Huddle documents and Plan Room versions name these bytes — the ONE count. */
  pdfReferences(pdfHash: string): Promise<number>;

  /**
   * Retention (§6): remove the bytes of every version that is not current, has been
   * superseded for `retentionDays`, and is not pinned by a live share, a markup set or a
   * Huddle that still exists. Sets `removedAt`; releases each blob nothing else names.
   * ⚠ Everything — the pins, the count, the delete — inside ONE transaction.
   */
  applyRetention(planroomId: string, now: number): Promise<{ removed: { fileId: string; version: number }[]; released: string[] }>;

  /**
   * Delete a Plan Room and leave a tombstone (`state: "deleted"`, the code lookup kept so
   * a correct code answers 410, the password hash dropped, the host key emptied). Returns
   * the blob keys released, or null when there was nothing to delete.
   */
  deletePlanroom(planroomId: string, at: number, by: string): Promise<string[] | null>;
}

export type PlanroomCapableStore = RoomStore & PlanroomStore;

/** Does this store host Plan Rooms? Narrowing, so a caller cannot forget the check. */
export function hasPlanroomStore(store: RoomStore): store is PlanroomCapableStore {
  return typeof (store as Partial<PlanroomStore>).createPlanroom === "function";
}

/** The prefix of a Plan Room's own (non-content-addressed) blobs — its markup sets. */
export const planroomBlobPrefix = (planroomId: string): string => `planroom/${planroomId}/`;
export const markupSetBlobKey = (planroomId: string, id: string): string => `${planroomBlobPrefix(planroomId)}markupsets/${id}.json`;

/**
 * Does this room belong to this Plan Room? ⚠ Exact id or exact `doc:<id>/` prefix, never
 * a bare `startsWith(id)` — the rule `isRoomOfHuddle` states.
 */
export function isRoomOfPlanroom(roomId: string, planroomId: string): boolean {
  return roomId === `project:${planroomId}` || roomId.startsWith(`doc:${planroomId}/`);
}

/** The key two names collide on within a folder — case-insensitive, Unicode-normalised. */
export const nameKey = (name: string): string => name.normalize("NFC").toLowerCase();

const DAY_MS = 86_400_000;

/**
 * Which versions retention may remove, given every version of every file and what pins
 * them. PURE — both backends call it inside their transaction, so they cannot disagree
 * about the rule, and the rule is tested once without a database.
 *
 * ⚠ A version's age is counted from when it was SUPERSEDED — the time the next version
 * arrived — not from when it was made (`docs/PLANROOM.md` §6, Q-P4).
 */
export function retentionVictims(
  p: Pick<PlanroomRecord, "retentionDays">,
  files: readonly Pick<PlanroomFileRecord, "fileId" | "currentVersion">[],
  versions: readonly Pick<PlanroomVersionRecord, "fileId" | "version" | "at" | "removedAt">[],
  pinned: (fileId: string, version: number) => boolean,
  now: number,
): { fileId: string; version: number }[] {
  if (p.retentionDays === null) return [];
  const keepMs = p.retentionDays * DAY_MS;
  const current = new Map(files.map((f) => [f.fileId, f.currentVersion]));
  const byFile = new Map<string, Pick<PlanroomVersionRecord, "version" | "at" | "removedAt">[]>();
  for (const v of versions) byFile.set(v.fileId, [...(byFile.get(v.fileId) ?? []), v]);
  const out: { fileId: string; version: number }[] = [];
  for (const [fileId, vs] of byFile) {
    const cur = current.get(fileId);
    if (cur === undefined) continue;
    const sorted = [...vs].sort((a, b) => a.version - b.version);
    for (let i = 0; i < sorted.length; i++) {
      const v = sorted[i]!;
      if (v.version >= cur || v.removedAt !== undefined) continue;
      const next = sorted[i + 1];
      if (!next) continue;
      if (next.at + keepMs > now) continue;
      if (pinned(fileId, v.version)) continue;
      out.push({ fileId, version: v.version });
    }
  }
  return out;
}

/** Is a share still pinning its version at `now`? Revoked or expired shares pin nothing. */
export const shareIsLive = (s: Pick<PlanroomShareRecord, "revokedAt" | "expiresAt">, now: number): boolean =>
  s.revokedAt === undefined && (s.expiresAt === undefined || s.expiresAt > now);

/** The tombstone a deleted Plan Room leaves — `tombstoneOf`'s reasoning for a Huddle. */
export function planroomTombstoneOf(p: PlanroomRecord, at: number): PlanroomRecord {
  const { passwordHash: _dropped, ...rest } = p;
  return { ...rest, hostKeyHash: "", state: "deleted", deletedAt: at, updatedAt: at };
}
