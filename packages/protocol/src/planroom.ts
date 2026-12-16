/**
 * The Plan Room — the shapes it is made of, over HTTP and in its rooms.
 * `docs/PLANROOM.md` is the specification; this file is its step 2 (§9).
 *
 * A **Plan Room** is a lasting shared store of a team's PDFs: folders, files, a version
 * history per file, check-out / check-in with two lock modes, share links and retention.
 * It is joined like a Huddle, with the same four roles, and it never finishes
 * (`amalgative_redline` `spec.md` §64).
 *
 * ## ⚠⚠ Direction: THIS repo owns the shape, Redline mirrors it — coupling (12)
 *
 * Every Plan Room record is **server-authored** — versions, check-outs, the invite list —
 * and rendered by Redline. Coupling (11)'s direction: a change starts HERE, lands, is
 * PUSHED, and only then is mirrored in Redline (`src/ipc/planroomProtocol.ts`). Both sides
 * guard the coupling with drift tests (`vendorDrift.test.ts` here and `planroomDrift.test.ts`
 * there) under `PLANROOM_SCHEMA_VERSION`.
 *
 * ⚠ **Two disciplines, as `huddleProtocol.ts` on Redline's side already expects:**
 * REQUEST schemas are `.strict()` (a field the server does not know is a refusal, never
 * silently ignored); RESPONSE schemas are `.passthrough()` (a field added later degrades
 * to "ignored" on an older client instead of making a whole reply unreadable). The
 * ENUMERATIONS are exact.
 *
 * ## ⚠ What does NOT change, deliberately
 *
 * `messages.ts` is untouched: no new frame, no new error code, no `PROTOCOL_VERSION` or
 * markup `SCHEMA_VERSION` bump (both exact-equality gates; bumping either locks every
 * client out). A whole-document lock is explained with the existing `roomState` frame
 * and refused with the existing `document_locked` code (`docs/PLANROOM.md` §5.2).
 *
 * ## ⚠ "Version", never "revision"
 *
 * A revision — Rev A, Issued for Construction — is a CONTROLLED thing and belongs to the
 * document-control product, Record. A Plan Room version is "the bytes changed and here is
 * who changed them" (§64.1). One word for both is how two registers start disagreeing.
 * The seam with Record is OPEN — `docs/PLANROOM.md` §8.
 */

import { z } from "zod";
import { parseRoomId } from "./roomId.ts";

/**
 * Bump the MAJOR when a stored record or a reply below changes MEANING, so an old client
 * and a new server would disagree about what the same bytes say. A new optional field is
 * a MINOR.
 */
export const PLANROOM_SCHEMA_VERSION = "1.0.0";

/* ── identity ─────────────────────────────────────────────────────────────── */

/**
 * `pr-` + 16 lower-case base32 characters (80 bits).
 *
 * ⚠⚠ **The prefix is load-bearing**, exactly as Huddle's `h-` is: a Plan Room's rooms
 * sit in the `project` slot of the room id, which is SHARED with Sequence's project ids
 * on the same server. `huddle.ts` already reserves `pr-` for this.
 */
export const PLANROOM_ID_RE = /^pr-[a-z2-7]{16}$/;
export const PlanroomIdSchema = z.string().regex(PLANROOM_ID_RE, "not a Plan Room id (pr- + 16 base32)");
export const isPlanroomId = (s: string): boolean => PLANROOM_ID_RE.test(s);

/**
 * A file's id — SERVER-minted, `f-` + 12 base32, and never changed. It is the file's
 * markup room's `docId` (`doc:<planroomId>/<fileId>`), which is why a rename or a move
 * changes its name or folder and never this: markups are on the FILE (§64.1).
 */
export const FILE_ID_RE = /^f-[a-z2-7]{12}$/;
export const FileIdSchema = z.string().regex(FILE_ID_RE, "not a file id (f- + 12 base32)");

/** A markup set's id — `ms-` + 12 base32. */
export const MarkupSetIdSchema = z.string().regex(/^ms-[a-z2-7]{12}$/, "not a markup set id");

/* ── rooms ────────────────────────────────────────────────────────────────── */

/**
 * The Plan Room a room belongs to, or null when it is not a Plan Room's room.
 *
 * ⚠⚠ The server's authorizer asks this BEFORE the join-code check: a Plan Room room is
 * admitted ONLY by a Plan Room ticket. Without that, anyone holding the server's join
 * code could open a Plan Room's files — no code, no password, no invite.
 */
export function planroomIdOfRoom(room: string): string | null {
  const r = parseRoomId(room);
  return r && isPlanroomId(r.projectId) ? r.projectId : null;
}

/**
 * Is this a room a Plan Room can actually HAVE — its control room, or a file's room with
 * a well-formed file id? ⚠ Kept SEPARATE from `planroomIdOfRoom` for Huddle's reason
 * (`huddleRooms.ts`): a room that claims a Plan Room's id with a malformed file id must
 * still count as that Plan Room's — and be REFUSED — never fall through to the join code.
 */
export function isWellFormedPlanroomRoom(room: string): boolean {
  const r = parseRoomId(room);
  if (!r || !isPlanroomId(r.projectId)) return false;
  return r.scope === "project" || FileIdSchema.safeParse(r.docId).success;
}

export const planroomControlRoom = (planroomId: string): string => `project:${planroomId}`;
export const planroomFileRoom = (planroomId: string, fileId: string): string => `doc:${planroomId}/${fileId}`;

/* ── the enumerations the mirror must spell identically ───────────────────── */

/** ⚠ It never finishes (§64.2). `deleted` is a tombstone: a correct code answers 410. */
export const PLANROOM_STATES = ["open", "deleted"] as const;
export type PlanroomState = (typeof PLANROOM_STATES)[number];
export const PlanroomStateSchema = z.enum(PLANROOM_STATES);

/**
 * §64.2: "the same roles (View / Markup / Manage / Host)" as a Huddle. ⚠ Spelled out
 * literally rather than re-exported from `huddle.ts`, so the mirror's drift test can read
 * the list in THIS file; `planroom.test.ts` asserts the two lists are equal.
 */
export const PLANROOM_INVITE_ROLES = ["view", "markup", "manage"] as const;
export type PlanroomInviteRole = (typeof PLANROOM_INVITE_ROLES)[number];
export const PlanroomInviteRoleSchema = z.enum(PLANROOM_INVITE_ROLES);

export const PLANROOM_ROLES = ["view", "markup", "manage", "host"] as const;
export type PlanroomRole = (typeof PLANROOM_ROLES)[number];
export const PlanroomRoleSchema = z.enum(PLANROOM_ROLES);

/** Invite (an address on the list AND the code) or open (the code alone, at `openRole`). */
export const PLANROOM_MODES = ["invite", "open"] as const;
export type PlanroomMode = (typeof PLANROOM_MODES)[number];
export const PlanroomModeSchema = z.enum(PLANROOM_MODES);

/**
 * §64.3's two lock modes, ⚠ ORDERED from loose to strict — the order is what "tighten,
 * never loosen" is computed from.
 *
 * - `drawing` (the default): the PDF is locked to the holder; the file's markups stay open
 *   to everyone with Markup.
 * - `document`: the PDF AND the markups are locked; everyone but the holder is read-only
 *   on that file.
 */
export const LOCK_MODES = ["drawing", "document"] as const;
export type LockMode = (typeof LOCK_MODES)[number];
export const LockModeSchema = z.enum(LOCK_MODES);

/**
 * May a check-out take `requested` in a Plan Room whose setting is `setting`? ⚠ Only as
 * strict or stricter: "can be tightened per check-out, never loosened by the person
 * taking it" (§64.3).
 */
export function lockModeAllowed(setting: LockMode, requested: LockMode): boolean {
  return LOCK_MODES.indexOf(requested) >= LOCK_MODES.indexOf(setting);
}

/**
 * Why a join was refused. ⚠ `bad-code` also covers "no such Plan Room" and answers
 * identically (no enumeration); `deleted` is answered only to a CORRECT code (HTTP 410);
 * validity before password, so a wrong code is never a password oracle.
 */
export const PLANROOM_JOIN_REFUSALS = ["bad-code", "password-required", "password-wrong", "not-invited", "deleted"] as const;
export type PlanroomJoinRefusal = (typeof PLANROOM_JOIN_REFUSALS)[number];

/* ── who may do what — ONE table, read by the enforcer and by the buttons ─── */

/**
 * Every Plan Room action and the least role that may take it (`docs/PLANROOM.md` §3.3).
 *
 * ⚠ One table for the server that ENFORCES and the client that decides which buttons to
 * show — two copies of "who may break a lock" is how a panel offers a button the server
 * refuses. ⚠ Writing markups is `markup`, but the LOCK is checked separately
 * (`mayWriteMarkups`): a role alone never says a whole-document-locked file is writable.
 */
export const PLANROOM_ACTIONS = {
  open: "view",
  checkOut: "markup",
  /** Check in or undo — the HOLDER's own check-out. Holding it is checked separately. */
  checkIn: "markup",
  addFile: "manage",
  editFolders: "manage",
  editFile: "manage",
  deleteFile: "manage",
  share: "manage",
  invite: "manage",
  setRoleBelowManage: "manage",
  setMode: "manage",
  startHuddle: "manage",
  removeMarkupSet: "manage",
  readEvents: "manage",
  grantManage: "host",
  settings: "host",
  breakCheckOut: "host",
  delete: "host",
} as const satisfies Record<string, PlanroomRole>;
export type PlanroomAction = keyof typeof PLANROOM_ACTIONS;

const RANK: Record<PlanroomRole, number> = { view: 0, markup: 1, manage: 2, host: 3 };

/** May someone holding `role` take `action`? */
export function mayTakePlanroom(role: PlanroomRole, action: PlanroomAction): boolean {
  return RANK[role] >= RANK[PLANROOM_ACTIONS[action]];
}

/**
 * May `identity`, holding `role`, write markups on a file whose check-out is `checkout`?
 *
 * ⚠⚠ The two gates are independent and BOTH must pass: a View member cannot mark up an
 * unlocked file, and under a WHOLE-DOCUMENT lock not even the host can mark up a file
 * somebody else holds — the lock exists so "nothing may move under them" (§64.3). The
 * host's remedy is to break the lock, deliberately, with the warning — never to write
 * around it. A DRAWING lock leaves markups open to everyone with Markup.
 */
export function mayWriteMarkups(
  role: PlanroomRole,
  identity: string,
  checkout: { holder: string; mode: LockMode } | null | undefined,
): boolean {
  if (RANK[role] < RANK.markup) return false;
  if (!checkout || checkout.mode === "drawing") return true;
  return checkout.holder === identity;
}

/* ── folders and names ────────────────────────────────────────────────────── */

/** A folder path segment, or a file name: no separator, no control character, not `.`/`..`. */
const SEGMENT_RE = /^[^/\\\u0000-\u001f\u007f]+$/;
const segmentOk = (s: string, max: number): boolean =>
  s.length >= 1 && s.length <= max && SEGMENT_RE.test(s) && s !== "." && s !== ".." && s.trim() === s;

/** How deep a folder tree may go. A ceiling so a path cannot be a denial of service. */
export const MAX_FOLDER_DEPTH = 16;

/**
 * A folder is a PATH: `/` (the root, which always exists) or `/A/B/C`.
 *
 * ⚠ Folders are storage layout, NOT a register (`docs/PLANROOM.md` §8, Q-P1): a path has
 * no metadata and no permissions. ⚠ Rejected rather than normalised: `//`, a trailing
 * `/`, `.`/`..`, a backslash, surrounding spaces. A path that means the same as another
 * but is spelled differently would make two folders one person sees as one.
 */
export const FolderPathSchema = z.string().max(1000).refine((p) => {
  if (p === "/") return true;
  if (!p.startsWith("/") || p.endsWith("/")) return false;
  const segs = p.slice(1).split("/");
  return segs.length <= MAX_FOLDER_DEPTH && segs.every((s) => segmentOk(s, 100));
}, "not a folder path (/ or /A/B, no empty, '.', '..' or '\\' segments)");

/** A file's display name, unique within its folder case-insensitively. */
export const FileNameSchema = z.string().refine((n) => segmentOk(n, 200), "not a file name");

/** The folder that holds `path` (`/A/B` → `/A`; `/A` → `/`). The root has no parent. */
export function parentFolder(path: string): string | null {
  if (path === "/") return null;
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/**
 * Is `path` `folder` itself or somewhere inside it? ⚠ By whole segments: `/A` does NOT
 * contain `/AB`, which a bare `startsWith` would say it does.
 */
export function isWithinFolder(path: string, folder: string): boolean {
  if (folder === "/") return true;
  return path === folder || path.startsWith(`${folder}/`);
}

/* ── time rules ───────────────────────────────────────────────────────────── */

const DAY_MS = 86_400_000;

/** §64.3: a check-out becomes STALE (breakable, never broken) after this many days. */
export const DEFAULT_STALE_DAYS = 7;

/**
 * Is a check-out stale at `now`? ⚠ Stale means BREAKABLE — reported so the UI can offer
 * the host the break — and nothing ever releases a lock because of it (§64.3: "a lock
 * never silently evaporates into a writable file"). Inclusive at the boundary.
 */
export function isStaleCheckout(since: number, staleDays: number, now: number): boolean {
  return since + staleDays * DAY_MS <= now;
}

/** Retention: days a version is kept after it is SUPERSEDED; `null` = keep everything (the default). */
export const MAX_PLANROOM_RETENTION_DAYS = 3650;
export const PlanroomRetentionSchema = z.number().int().min(1).max(MAX_PLANROOM_RETENTION_DAYS).nullable();

/* ── HTTP: create and join ───────────────────────────────────────────────── */

const Note = z.string().max(2000);
const Identity = z.string().trim().min(1).max(320);

/**
 * `POST /planrooms`. ⚠ Who may create is HUDDLE's rule and the same list: the server
 * admin (a header, never this body), the shared host code, or a personal host code the
 * admin issued (`docs/PLANROOM.md` §3.1).
 */
export const CreatePlanroomRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    identity: Identity,
    hostCode: z.string().min(1).max(200).optional(),
    mode: PlanroomModeSchema.default("invite"),
    /** ⚠ Never `manage`: code-only must not hand out invite rights. */
    openRole: z.enum(["view", "markup"]).default("markup"),
    password: z.string().min(1).max(200).optional(),
    lockMode: LockModeSchema.default("drawing"),
    retentionDays: PlanroomRetentionSchema.default(null),
    staleDays: z.number().int().min(1).max(365).default(DEFAULT_STALE_DAYS),
  })
  .strict();
export type CreatePlanroomRequest = z.infer<typeof CreatePlanroomRequestSchema>;

/** ⚠⚠ `code` and `hostKey` are shown ONCE — here — and only their hashes are stored. */
export const CreatePlanroomResponseSchema = z
  .object({ planroomId: PlanroomIdSchema, code: z.string().min(1), hostKey: z.string().min(1) })
  .passthrough();

/** `POST /planrooms/join`. `hostKey` makes the join a HOST join — the key, never the name. */
export const JoinPlanroomRequestSchema = z
  .object({
    code: z.string().min(1).max(200),
    password: z.string().min(1).max(200).optional(),
    identity: Identity,
    hostKey: z.string().min(1).max(200).optional(),
  })
  .strict();
export type JoinPlanroomRequest = z.infer<typeof JoinPlanroomRequestSchema>;

/** Where the Plan Room's bytes are (§64.14): the server the host chose, and its folder. */
export const StoredAtSchema = z.object({ kind: z.literal("self-hosted"), folder: z.string() }).passthrough();

export const JoinPlanroomResponseSchema = z
  .object({
    planroomId: PlanroomIdSchema,
    /** HMAC ticket, TTL 10 min: `Authorization: Bearer` on HTTP, `hello.token` in its rooms. */
    ticket: z.string().min(1),
    role: PlanroomRoleSchema,
    /** ⚠ Always `false` in P1: on self-hosted a name is a claim (§63.9). */
    verified: z.boolean(),
    title: z.string(),
    state: PlanroomStateSchema,
    lockMode: LockModeSchema,
    storedAt: StoredAtSchema,
  })
  .passthrough();
export type JoinPlanroomResponse = z.infer<typeof JoinPlanroomResponseSchema>;

/* ── HTTP: what a member reads ────────────────────────────────────────────── */

export const CheckoutSummarySchema = z
  .object({
    holder: z.string(),
    since: z.number().int(),
    mode: LockModeSchema,
    note: z.string().optional(),
    /** Stale = BREAKABLE by the host. Nothing is released because of it. */
    stale: z.boolean(),
  })
  .passthrough();
export type CheckoutSummary = z.infer<typeof CheckoutSummarySchema>;

export const PlanroomFileSummarySchema = z
  .object({
    fileId: FileIdSchema,
    folder: z.string(),
    name: z.string(),
    position: z.number().int().min(0),
    currentVersion: z.number().int().min(1),
    /** sha256 of the CURRENT version — Redline compares a local copy before downloading. */
    pdfHash: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().min(0),
    checkout: CheckoutSummarySchema.nullable(),
  })
  .passthrough();
export type PlanroomFileSummary = z.infer<typeof PlanroomFileSummarySchema>;

/** `GET /planrooms/:id` — the whole tree, one reply. */
export const PlanroomSummarySchema = z
  .object({
    planroomId: PlanroomIdSchema,
    title: z.string(),
    state: PlanroomStateSchema,
    role: PlanroomRoleSchema,
    mode: PlanroomModeSchema,
    lockMode: LockModeSchema,
    retentionDays: z.number().int().nullable(),
    staleDays: z.number().int(),
    storedAt: StoredAtSchema,
    folders: z.array(z.string()),
    files: z.array(PlanroomFileSummarySchema),
  })
  .passthrough();

/** One row of a file's history (§64.5), newest first. */
export const PlanroomVersionSummarySchema = z
  .object({
    version: z.number().int().min(1),
    author: z.string(),
    at: z.number().int(),
    note: z.string().optional(),
    bytes: z.number().int().min(0),
    pdfHash: z.string(),
    current: z.boolean(),
    /** Set when retention removed the BYTES; the row — who, when, the note — stays. */
    removedAt: z.number().int().optional(),
  })
  .passthrough();

export const MarkupSetSummarySchema = z
  .object({
    id: MarkupSetIdSchema,
    fileId: FileIdSchema,
    version: z.number().int().min(1),
    name: z.string(),
    huddleId: z.string(),
    round: z.number().int().min(1),
    markups: z.number().int().min(0),
    at: z.number().int(),
  })
  .passthrough();

/* ── HTTP: what Manage and the holder send ────────────────────────────────── */

export const CreateFolderRequestSchema = z.object({ path: FolderPathSchema }).strict();
/** Rename IS move: every folder and file under `from` moves with it, in one transaction. */
export const MoveFolderRequestSchema = z.object({ from: FolderPathSchema, to: FolderPathSchema }).strict();
/** ⚠ Only an EMPTY folder can be deleted — no subfolder, no file (`HUDDLE.md` §B2). */
export const DeleteFolderRequestSchema = z.object({ path: FolderPathSchema }).strict();

/** Rename, move or reorder a file. Its id — and so its markups — never change. */
export const FilePatchRequestSchema = z
  .object({
    name: FileNameSchema.optional(),
    folder: FolderPathSchema.optional(),
    position: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

export const CheckoutRequestSchema = z
  .object({
    /** Absent = the Plan Room's setting. Stricter is allowed; looser is refused. */
    mode: LockModeSchema.optional(),
    note: Note.optional(),
  })
  .strict();

/**
 * Break someone else's check-out (host). ⚠ Without `confirm: true` the server answers 409
 * with the holder, since when, whether it is stale, and the WARNING that the holder's
 * unpublished work is lost — so the dialog can say it before anything is broken.
 * ⚠⚠ Confirming must NAME the holder the host was shown. Between the 409 and the confirm,
 * the holder may have checked in and somebody else checked out; a bare `confirm` would then
 * break a lock the host never saw. The server releases only if the holder still matches.
 */
export const BreakCheckoutRequestSchema = z
  .object({ confirm: z.boolean().optional(), holder: z.string().trim().min(1).max(320).optional() })
  .strict();

export const PlanroomInviteRequestSchema = z
  .object({
    email: z.string().trim().min(3).max(254),
    role: PlanroomInviteRoleSchema,
    /** Plaintext join code for sending an invite email (verified against codeHash, never stored). */
    code: z.string().min(1).max(200).optional(),
  })
  .strict();
export const PlanroomInviteRemoveSchema = z.object({ email: z.string().trim().min(1).max(254) }).strict();
export const PlanroomModeRequestSchema = z
  .object({ mode: PlanroomModeSchema, openRole: z.enum(["view", "markup"]).optional() })
  .strict();

/**
 * The host's settings. ⚠ `password: null` REMOVES the password; absent leaves it alone.
 * ⚠ Tightening `lockMode` does not touch check-outs already taken — each keeps the mode
 * it was taken with; the setting governs the next one.
 */
export const PlanroomSettingsRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    lockMode: LockModeSchema.optional(),
    retentionDays: PlanroomRetentionSchema.optional(),
    staleDays: z.number().int().min(1).max(365).optional(),
    password: z.string().min(1).max(200).nullable().optional(),
  })
  .strict();

/* ── share links (§64.12) ─────────────────────────────────────────────────── */

/**
 * `POST /planrooms/:id/shares`. `version` defaults to the CURRENT one at mint — a link
 * names bytes, and one that silently began serving a newer drawing would be a different
 * document under an old URL. ⚠ `noDownload` is a request, not a lock (§63.9): anything a
 * browser shows, a person can save, and the dialog must say so.
 */
export const CreateShareRequestSchema = z
  .object({
    fileId: FileIdSchema,
    version: z.number().int().min(1).optional(),
    expiresAt: z.number().int().positive().optional(),
    password: z.string().min(1).max(200).optional(),
    noDownload: z.boolean().optional(),
  })
  .strict();
export const RevokeShareRequestSchema = z.object({ id: z.string().min(1).max(100) }).strict();

/** A share link's target: ONE version of ONE file. */
export const planroomShareTarget = (planroomId: string, fileId: string, version: number): string =>
  `planroom:${planroomId}/${fileId}@${version}`;
/** The prefix of every share target in a Plan Room — a delete removes its links by it. */
export const planroomLinkPrefix = (planroomId: string): string => `planroom:${planroomId}/`;
export function parsePlanroomShareTarget(target: string): { planroomId: string; fileId: string; version: number } | null {
  const m = /^planroom:(pr-[a-z2-7]{16})\/(f-[a-z2-7]{12})@([1-9][0-9]{0,8})$/.exec(target);
  return m ? { planroomId: m[1]!, fileId: m[2]!, version: Number(m[3]) } : null;
}

/* ── starting a Huddle from Plan Room files (§64.4) ───────────────────────── */

/**
 * `POST /planrooms/:id/huddles` — a Huddle over chosen versions, with NO re-upload: the
 * Huddle's documents name the versions' bytes. ⚠ Needs Plan Room Manage AND the right to
 * create a Huddle on this server (the admin header or a host code) — both, because the
 * second is the server owner's answer to "who may start reviews here".
 */
export const StartHuddleRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    hostCode: z.string().min(1).max(200).optional(),
    files: z
      .array(z.object({ fileId: FileIdSchema, version: z.number().int().min(1).optional() }).strict())
      .min(1)
      .max(200)
      .refine((f) => new Set(f.map((x) => `${x.fileId}@${x.version ?? ""}`)).size === f.length, "a file version is listed twice"),
    mode: PlanroomModeSchema.optional(),
    openRole: z.enum(["view", "markup"]).optional(),
    password: z.string().min(1).max(200).optional(),
    retentionDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict();

export const PlanroomStateFrameSchema = z
  .object({
    t: z.literal("planroomState"),
    planroomId: PlanroomIdSchema,
    title: z.string().min(1),
    state: PlanroomStateSchema,
    mode: PlanroomModeSchema,
    lockMode: LockModeSchema,
    folders: z.array(z.string()),
    files: z.array(
      z
        .object({
          fileId: FileIdSchema,
          folder: z.string(),
          name: z.string().min(1),
          currentVersion: z.number().int().min(1),
          checkout: z
            .object({
              holder: z.string().min(1),
              since: z.number().int().nonnegative(),
              mode: LockModeSchema,
              note: z.string().optional(),
            })
            .strict()
            .optional(),
        })
        .strict(),
    ),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type PlanroomStateFrame = z.infer<typeof PlanroomStateFrameSchema>;
