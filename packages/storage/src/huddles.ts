/**
 * Where a Huddle lives on disk — `docs/HUDDLE.md` §A2.1, §A11 step 2.
 *
 * ⚠⚠ **A capability, not a widening of `RoomStore`**, on `DraftStore`'s precedent. A
 * store that does not implement it hosts no Huddles and says so through
 * `hasHuddleStore`, rather than half-implementing it. That is also how 0.7.3 being
 * SELF-HOSTED ONLY (owner, 2026-09-22) is stated in code: `SqliteStore` and
 * `MemoryStore` implement this; `CloudStore` does not, because nothing can mint a
 * ticket for a person on cloud yet.
 *
 * ⚠⚠ **Why the room store implements it, not a separate store.** Deleting a Huddle
 * has to delete its ROOMS (a control room and one room per document) and release its
 * PDF BLOBS, both of which this store already owns. A separate Huddle store would have
 * to reach into another store's tables to purge — and a purge split across two stores
 * is two transactions, so a crash between them leaves blobs nothing references, or
 * rows pointing at blobs that are gone.
 *
 * ## ⚠⚠ Blobs are content-addressed and SHARED
 *
 * A PDF is stored once as `pdf/<sha256>` (`VERSIONING.md` §4.2's key). Two Huddles over
 * the same drawing — or a Huddle started from a Plan Room (0.7.4) — hold ONE blob. So
 * deleting a Huddle must **reference-count** before it deletes a blob: `deleteHuddle`
 * returns only the keys it actually released, and a blob another Huddle still names
 * survives. That is §A11 step 2's gate, asserted in `huddleStore.test.ts`.
 *
 * ## What is never stored
 *
 * The join code, the password, the host key and a host's personal code are all stored
 * as HASHES. Hashing is the caller's job (step 3, scrypt); this layer only ever sees
 * the result, so there is no code path here that could log a secret.
 */

import type { DocumentStatus, HuddleInviteRole, HuddleMode, HuddleState } from "@amalgative/protocol";
import type { RoomStore } from "./store.ts";

/** One Huddle. Field names mirror the `huddles` table in §A2.1. */
export interface HuddleRecord {
  id: string;
  title: string;
  /** The creator's identity, as they declared it. The host is whoever holds the host key. */
  host: string;
  hostKeyHash: string;
  mode: HuddleMode;
  /** The role an open-mode joiner receives. Never `manage` — the schema refuses it. */
  openRole: "view" | "markup";
  codeHash: string;
  /** A keyed hash of the code, UNIQUE, so a join finds its Huddle without a table scan. */
  codeLookup: string;
  passwordHash?: string;
  state: HuddleState;
  round: number;
  /** Days after finishing; `null` = keep until the host deletes it. */
  retentionDays: number | null;
  purgeAt?: number;
  /**
   * §A3.3: invitees must PROVE their address (a mailed code, then a device token) before
   * they get their role. Omitted when off. ⚠ It governs roles that come from the invite
   * list; an open-mode walk-in is never mailed (owner, 2026-09-23) and stays unverified.
   */
  requireVerification?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface HuddleDocumentRecord {
  huddleId: string;
  /** Stable within the Huddle; it is the document room's `docId`. */
  docId: string;
  name: string;
  /** sha256 hex of the source bytes; the blob is `pdf/<pdfHash>`. */
  pdfHash: string;
  bytes: number;
  pages?: number;
  status: DocumentStatus;
  position: number;
  addedBy: string;
  addedAt: number;
}

export interface HuddleInviteRecord {
  huddleId: string;
  /** Lower-cased and trimmed — it is the identity key. */
  email: string;
  role: HuddleInviteRole;
  invitedAt: number;
  /** When the address was PROVED (§A3.3). Absent = never proved. */
  verifiedAt?: number;
}

export interface HuddleRoundRecord {
  huddleId: string;
  round: number;
  openedAt: number;
  finishedAt?: number;
  finishedBy?: string;
  /** `{ docId: roomClock }` frozen at finish — the archive of the round IS these clocks. */
  clocks?: Record<string, number>;
  /** The artifact manifest (§A7), stored as the server received it. */
  artifacts?: unknown;
}

/**
 * An address's verification state in one Huddle. `challenge` is the outstanding code (a
 * keyed hash, never the code), absent once used or expired; `sends` are the times codes
 * were mailed in the last hour — the resend limit's memory (`mail.ts`).
 */
export interface HuddleVerificationRecord {
  huddleId: string;
  email: string;
  challenge?: { codeHash: string; sentAt: number; expiresAt: number; attemptsLeft: number };
  sends: number[];
}

/** A proved address's device token (§A3.3), stored as a hash. Revoked = dead. */
export interface HuddleDeviceTokenRecord {
  tokenHash: string;
  huddleId: string;
  email: string;
  createdAt: number;
  revokedAt?: number;
}

/** Append-only audit: who did what to a Huddle, and when. */
export interface HuddleEventRecord {
  huddleId: string;
  at: number;
  who: string;
  what: string;
  detail?: string;
}

/**
 * Somebody the server admin has added as allowed to CREATE Huddles (owner, 2026-09-23).
 *
 * ⚠ On self-hosted an identity is only claimed, so this row alone proves nothing: the
 * person proves they are this row by presenting the personal code whose hash is here.
 */
export interface HuddleHostRecord {
  identity: string;
  codeHash: string;
  addedAt: number;
  addedBy: string;
}

export interface HuddleStore {
  createHuddle(h: HuddleRecord): Promise<void>;
  getHuddle(id: string): Promise<HuddleRecord | null>;
  /** ⚠ By the keyed hash of the code — never by the code itself. */
  findHuddleByCodeLookup(codeLookup: string): Promise<HuddleRecord | null>;
  /** Replace the mutable fields. `id`, `createdAt` and `codeLookup`'s uniqueness are not negotiable. */
  updateHuddle(h: HuddleRecord): Promise<void>;
  listHuddles(): Promise<HuddleRecord[]>;

  putHuddleDocument(d: HuddleDocumentRecord): Promise<void>;
  /**
   * ADD a document with its PDF — the blob and the row together, atomically, and only
   * if the Huddle is OPEN and no document already has that id. `position` is assigned
   * here, after every existing document.
   *
   * ⚠⚠ Why not `putBlob` then `putHuddleDocument`: between the two, a purge of ANOTHER
   * Huddle over the same drawing counts the blob's references, finds none (the new row
   * is not written yet) and deletes it — and the row then lands pointing at nothing, a
   * document that 500s for everyone. And the Huddle's state and the duplicate id were
   * checked BEFORE those awaits, so a purge could slip a row under a tombstone and two
   * racing uploads to one id could overwrite each other. All three checks happen here,
   * in the same transaction as the write (§A8's in-flight-upload hazard, from the side
   * that uploads).
   */
  addHuddleDocument(d: Omit<HuddleDocumentRecord, "position">, pdf: Uint8Array): Promise<AddDocumentResult>;
  /**
   * CHANGE a document's status, name or position — only if the Huddle is OPEN and the
   * document exists, both re-checked in the same write. ⚠ The same gap `addHuddleDocument`
   * closes: an upsert after an await would re-insert a row a purge had just deleted — a
   * document under a tombstone — or change one in a Huddle that had just been finished.
   */
  patchHuddleDocument(huddleId: string, docId: string, patch: DocumentPatch): Promise<PatchDocumentResult>;
  listHuddleDocuments(huddleId: string): Promise<HuddleDocumentRecord[]>;

  putHuddleInvite(i: HuddleInviteRecord): Promise<void>;
  removeHuddleInvite(huddleId: string, email: string): Promise<void>;
  listHuddleInvites(huddleId: string): Promise<HuddleInviteRecord[]>;

  putHuddleRound(r: HuddleRoundRecord): Promise<void>;
  listHuddleRounds(huddleId: string): Promise<HuddleRoundRecord[]>;

  appendHuddleEvent(e: HuddleEventRecord): Promise<void>;
  listHuddleEvents(huddleId: string): Promise<HuddleEventRecord[]>;

  /* §A3.3 — email verification. A pending code per (Huddle, address), and the device
     tokens a proved address is given. ⚠ Neither stores a secret: the code and the token
     are kept only as keyed hashes. */
  getVerification(huddleId: string, email: string): Promise<HuddleVerificationRecord | null>;
  putVerification(v: HuddleVerificationRecord): Promise<void>;
  putDeviceToken(t: HuddleDeviceTokenRecord): Promise<void>;
  findDeviceToken(tokenHash: string): Promise<HuddleDeviceTokenRecord | null>;
  /** Revoke every device token of this address in this Huddle — when it is taken off the list. */
  revokeDeviceTokens(huddleId: string, email: string, at: number): Promise<void>;

  upsertHuddleHost(h: HuddleHostRecord): Promise<void>;
  getHuddleHost(identity: string): Promise<HuddleHostRecord | null>;
  listHuddleHosts(): Promise<HuddleHostRecord[]>;
  removeHuddleHost(identity: string): Promise<void>;

  /** How many Huddle documents name this PDF, across every Huddle. */
  pdfReferences(pdfHash: string): Promise<number>;

  /**
   * Delete a Huddle entirely: its rows, its control room, every document room, and
   * each PDF blob that NO OTHER Huddle still references. Returns the blob keys it
   * released, so a caller (and a test) can see exactly what went.
   *
   * ⚠⚠ ATOMIC where the backend allows it. SQLite does it in one transaction: a crash
   * mid-purge must not leave rows pointing at deleted blobs, or blobs nothing names.
   */
  deleteHuddle(huddleId: string): Promise<string[]>;

  /**
   * Purge a Huddle and leave a TOMBSTONE — `docs/HUDDLE.md` §A8. Deletes everything
   * `deleteHuddle` does EXCEPT the `huddles` row, which is rewritten as the tombstone
   * (see `tombstoneOf`), and records the purge as the Huddle's one remaining event.
   * Also deletes the Huddle's round-archive blobs (`huddle/<id>/…`, §A5).
   *
   * Returns the blob keys released, or `null` when nothing was purged: no such Huddle,
   * already a tombstone, or `onlyIfDue` was set and the Huddle is not due.
   *
   * ⚠⚠ `onlyIfDue` re-checks `isDueForPurge` INSIDE the transaction. The sweeper
   * lists Huddles and then purges them one at a time; a host who reopens a Huddle in
   * between has cleared its `purgeAt`, and the purge must see that rather than the
   * sweeper's stale copy.
   *
   * ⚠⚠ Reference-counting happens INSIDE the same transaction as the delete (§A8's
   * in-flight-upload hazard), and the transaction contains no `await`: nothing else
   * on this connection can run between the count and the delete.
   */
  purgeHuddle(huddleId: string, opts: PurgeOptions): Promise<string[] | null>;
}

export interface DocumentPatch {
  status?: HuddleDocumentRecord["status"];
  name?: string;
  position?: number;
}
/** What `patchHuddleDocument` did; `before` is the row as it was, so a caller can tell what changed. */
export type PatchDocumentResult =
  | { ok: true; before: HuddleDocumentRecord; doc: HuddleDocumentRecord }
  | { ok: false; reason: "gone" | "not-open" | "missing" };

/** What `addHuddleDocument` did. `gone` = no such Huddle, or a tombstone. */
export type AddDocumentResult =
  | { ok: true; doc: HuddleDocumentRecord }
  | { ok: false; reason: "gone" | "not-open" | "exists" };

export interface PurgeOptions {
  /** When the purge happens. Becomes the tombstone's `purgeAt` and `updatedAt`. */
  at: number;
  /** Who purged it, for the event — `"retention"` for the sweeper, an identity for a host. */
  by: string;
  /** Purge only if `isDueForPurge(h, at)`, re-checked inside the transaction. The sweeper sets it. */
  onlyIfDue?: boolean;
}

/** Who the sweeper records as having purged a Huddle. */
export const RETENTION_ACTOR = "retention";

/**
 * Is this Huddle due to be purged by the retention sweeper at `now`? §A5/§A8.
 *
 * ⚠⚠ ONLY a FINISHED Huddle. An OPEN or FINISHING one is never swept, even if it
 * somehow carries a `purgeAt` (reopen clears it, but a bug that forgot to must not
 * turn into deleting a Huddle people are working in). A tombstone is never swept
 * again. ⚠ The boundary is INCLUSIVE: `purgeAt === now` is due (§A8: `purge_at <= now`).
 */
export function isDueForPurge(h: Pick<HuddleRecord, "state" | "purgeAt">, now: number): boolean {
  return h.state === "finished" && h.purgeAt !== undefined && h.purgeAt <= now;
}

/**
 * The tombstone a purged Huddle leaves — what survives, and why.
 *
 * KEPT: `id`, `title`, `host`, `mode`, `openRole`, `round`, `retentionDays`,
 * `createdAt` — §A8 asks for "title, dates" so a late link can say *"This Huddle was
 * deleted on <date>"*. ⚠⚠ `codeHash` and `codeLookup` are KEPT: a joiner holding the
 * CORRECT code must get `410 purged`, and without them the join cannot find the row and
 * answers `bad-code`, which tells a person with a real invitation that they typed it
 * wrong. Keeping the lookup (UNIQUE) also retires that code for good.
 *
 * SET: `state = "purged"`; `purgeAt = at` — ⚠ on a tombstone `purgeAt` means WHEN IT
 * WAS PURGED (the "deleted on" date), which can be later than the date it was due if the
 * server was down; `updatedAt = at`.
 *
 * DROPPED: `passwordHash` — a person's chosen password, possibly reused elsewhere, has
 * no job once the Huddle is gone (the join refuses a purged Huddle BEFORE it asks for a
 * password), so keeping its hash forever is pure liability. `hostKeyHash` is emptied (the
 * column is NOT NULL): the host key opens nothing on a tombstone, and an empty string is
 * not a parseable hash, so it can never verify.
 */
export function tombstoneOf(h: HuddleRecord, at: number): HuddleRecord {
  const { passwordHash: _dropped, ...rest } = h;
  return { ...rest, hostKeyHash: "", state: "purged", purgeAt: at, updatedAt: at };
}

/**
 * The purge's one surviving event. ⚠ The rest of `huddle_events` is deleted WITH the
 * Huddle: it names every attendee (`join` events carry their identity) and what they did,
 * and a retention promise of "deleted after N days" that kept the attendance record
 * forever would not be one. The tombstone keeps a single line saying the purge happened.
 */
export function purgeEventOf(h: HuddleRecord, released: readonly string[], opts: PurgeOptions): HuddleEventRecord {
  return {
    huddleId: h.id, at: opts.at, who: opts.by, what: "purge",
    detail: JSON.stringify({ due: h.purgeAt ?? null, released: released.length }),
  };
}

/**
 * Does this room belong to this Huddle? Its control room exactly, or a document room
 * under its exact `doc:<id>/` prefix. ⚠ Never a bare `startsWith(id)`, which would
 * also match a Huddle whose id merely begins with this one.
 */
export function isRoomOfHuddle(roomId: string, huddleId: string): boolean {
  return roomId === huddleControlRoom(huddleId) || roomId.startsWith(`doc:${huddleId}/`);
}

/**
 * The prefix of every download link's `targetId` for this Huddle — protocol's
 * `huddleLinkTarget` builds under it (asserted in `huddleLinks.e2e.test.ts`). A purge
 * deletes those links: they name recipients, and outliving the Huddle they point into
 * would keep that list after the Huddle itself is gone.
 */
export const huddleLinkPrefix = (huddleId: string): string => `huddle:${huddleId}/`;

/** The prefix of a Huddle's own (non-content-addressed) blobs — §A5's round archives. */
export const huddleBlobPrefix = (huddleId: string): string => `huddle/${huddleId}/`;

export type HuddleCapableStore = RoomStore & HuddleStore;

/** Does this store host Huddles? Narrowing, so a caller cannot forget the check. */
export function hasHuddleStore(store: RoomStore): store is HuddleCapableStore {
  return typeof (store as Partial<HuddleStore>).createHuddle === "function";
}

/** The blob key for a Huddle document's PDF. One spelling, used by every backend. */
export const pdfBlobKey = (pdfHash: string): string => `pdf/${pdfHash}`;

/**
 * The room ids a Huddle owns: its control room and one per document.
 *
 * ⚠ The control room is `project:<huddleId>` — a slot SHARED with Sequence's project
 * ids, kept apart only by the `h-` prefix (see `@amalgative/protocol`'s `huddle.ts`).
 */
export const huddleControlRoom = (huddleId: string): string => `project:${huddleId}`;
export const huddleDocumentRoom = (huddleId: string, docId: string): string => `doc:${huddleId}/${docId}`;
