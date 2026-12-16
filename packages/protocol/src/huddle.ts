/**
 * Huddles — the shapes a Huddle is made of, on the wire and over HTTP.
 * `docs/HUDDLE.md` Part A is the specification; this file is its step 1 (§A11).
 *
 * A **Huddle** is what Redline shows a person where the wire says "room": a review
 * that holds SEVERAL documents, is joined by invitation or by code, and is finished
 * into a read-only archive. The user-facing name is the owner's (2026-09-22); the
 * protocol keeps `room` (§0).
 *
 * ## ⚠⚠ Direction: THIS repo owns the shape, Redline mirrors it
 *
 * Every Huddle record is **server-authored** — the state machine, the invites, the
 * rounds — and rendered by Redline. That is coupling (4)'s and (6)'s direction, not
 * (1)'s: a change starts HERE, lands, is PUSHED, and only then is mirrored in
 * `amalgative_redline/src/ipc/huddleProtocol.ts`. Redline's drift test reads this repo
 * at `origin/main`, so a mirror of something that exists only on a branch here is
 * either red or — worse — compared against a file that does not have it (§A10.1).
 * It is coupling **(11)** and carries its own `HUDDLE_SCHEMA_VERSION`.
 *
 * ## ⚠ What does NOT change, deliberately
 *
 * - **`PROTOCOL_VERSION`** — an EXACT-equality gate at the handshake (`host.ts:197`).
 *   Bumping it refuses every existing Redline build and every Sequence client, for
 *   frames Sequence never reads. The two new server→client frames below are
 *   ADDITIVE: both mirrors parse an unknown `t` without disconnecting.
 * - **`hello`** — the Huddle ticket rides in the existing `token` (§A3.2).
 * - **The markup `SCHEMA_VERSION`** — no markup invariant changes, and it is also the
 *   handshake gate for Sequence (`FAMILY_LOG.md`'s `[OPEN]` trap).
 * - **No new client→server frame.** Management is HTTP. `ClientMsgSchema` is a closed
 *   union, so a new client frame sent to an older server is refused outright — which is
 *   exactly the ordering hazard coupling (7) had to ship servers-first to avoid.
 */

import { z } from "zod";
import type { ManageRole } from "./permissionModel.ts";
export {
  ChatMessageSchema,
  HuddleChatPostRequestSchema,
  HuddleChatListResponseSchema,
  type ChatMessage,
  type HuddleChatPostRequest,
  type HuddleChatListResponse,
} from "./chat.ts";

/**
 * Bump the MAJOR when a stored Huddle record or a frame below changes MEANING, so an
 * old client and a new server would disagree about what the same bytes say. A new
 * optional field is a MINOR.
 *
 * 1.1.0 (2026-09-23) — §63.5's counts: a document's `pages`, `markups` and `viewers` and an
 * attendee's `looking` on `huddleState`, and `othersHere` on the join reply. All optional.
 *
 * 1.2.0 (2026-10-02) — §63.5's "the host" in My Huddles: optional `host` on the join reply
 * and on `huddleState`. The server has stored it since 1.0.0 and sent it only to the admin
 * page; without it a client learns who hosts a Huddle only while the host is connected.
 *
 * 1.3.0 (2026-12-16) — Live Huddle & room chat (`GET/POST /huddles/:id/chat`, `chatSend`,
 * `chatHistoryReq`, `chatMessage`, `chatHistory`). Additive HTTP routes and wire frames.
 */
export const HUDDLE_SCHEMA_VERSION = "1.3.0";

/* ── identity of a Huddle ─────────────────────────────────────────────────── */

/**
 * `h-` + 16 lower-case base32 characters (80 bits).
 *
 * ⚠⚠ **The prefix is load-bearing.** A Huddle's control room is `project:<huddleId>`
 * (§A2), and the `projectId` slot is SHARED with Sequence's project ids on the same
 * server. `h-` (and `pr-` for a Plan Room, 0.7.4) is what keeps the two namespaces
 * apart; Sequence must refuse to create a project id with either prefix. A `huddle:`
 * scope was the alternative and was rejected: it is a new room-id grammar every
 * client would have to learn, for a slot the wire already reserves.
 */
export const HUDDLE_ID_RE = /^h-[a-z2-7]{16}$/;
export const HuddleIdSchema = z.string().regex(HUDDLE_ID_RE, "not a Huddle id (h- + 16 base32)");
export const isHuddleId = (s: string): boolean => HUDDLE_ID_RE.test(s);

/**
 * A document's id WITHIN its Huddle. It is also the document room's `docId`
 * (`doc:<huddleId>/<docId>`), which is why it never changes once minted — renaming a
 * document changes its display `name`, never this.
 */
export const HuddleDocIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "not a document id");

/* ── the four enumerations the mirror must spell identically ──────────────── */

/**
 * §A5. ⚠ There is no `reopened` state: reopening returns a FINISHED Huddle to `open`
 * with `round + 1`. A separate state would be a second name for "writable", and the
 * two would drift the first time somebody added a rule to one of them.
 * ⚠ `finishing` is READ-ONLY from its first instant — the freeze is server-side and
 * immediate; only the rendering of the archive is slow (§A5, §A7).
 */
export const HUDDLE_STATES = ["open", "finishing", "finished", "purged"] as const;
export type HuddleState = (typeof HUDDLE_STATES)[number];
export const HuddleStateSchema = z.enum(HUDDLE_STATES);

/**
 * The roles an INVITE can carry (owner, 2026-09-23). `host` is not among them: the
 * host is whoever created the Huddle and holds its host key (§A3.4), and nobody is
 * invited INTO that. ⚠ No commenter role — Redline has no comment-only surface, and a
 * role whose only difference is a button that does not exist cannot be tested (§A4).
 */
export const HUDDLE_INVITE_ROLES = ["view", "markup", "manage"] as const;
export type HuddleInviteRole = (typeof HUDDLE_INVITE_ROLES)[number];
export const HuddleInviteRoleSchema = z.enum(HUDDLE_INVITE_ROLES);

/** What an attendee IS in a Huddle — an invite role, or the host. */
export const HUDDLE_ROLES = ["view", "markup", "manage", "host"] as const;
export type HuddleRole = (typeof HUDDLE_ROLES)[number];
export const HuddleRoleSchema = z.enum(HUDDLE_ROLES);

/**
 * §A6 (owner, 2026-09-23). ⚠ **`removed` is not deleted**: the document's room,
 * markups and PDF stay until the Huddle is purged, so a mistaken removal is undone by
 * setting it back to `open`. Review verdicts (approved / revise) were considered and
 * left out: that workflow belongs to document control (Record), not to Huddle.
 */
export const DOCUMENT_STATUSES = ["open", "locked", "removed"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export const DocumentStatusSchema = z.enum(DOCUMENT_STATUSES);

/**
 * §A3.1. `invite`: an email on the list AND the code. `open`: the code alone, at the
 * host's chosen default role.
 */
export const HUDDLE_MODES = ["invite", "open"] as const;
export type HuddleMode = (typeof HUDDLE_MODES)[number];
export const HuddleModeSchema = z.enum(HUDDLE_MODES);

/* ── roles onto the permission model — resolution reused, storage not ─────── */

/**
 * A Huddle role, as the permission model's `ManageRole` (§A4).
 *
 * ⚠ **`manage` → `admin` is chosen so it costs the wire NOTHING.** `serverRole` already
 * maps `admin` down to the wire's `editor`, and documents why: *"a sync room has no
 * admin… 'cannot invite' is enforced by whatever issues invitations"*. The Huddle HTTP
 * API is that issuer. So Manage needs no change to coupling (5) and no fifth wire role.
 * ⚠ Invites are NOT stored in `workspace_permissions` — that table is authored by
 * Sequence and replaced whole by `PUT /admin/permissions`, so Sequence's next PUT would
 * silently delete every invite.
 */
export function huddleRoleToManageRole(role: HuddleRole): ManageRole {
  switch (role) {
    case "view":
      return "viewer";
    case "markup":
      return "editor";
    case "manage":
      return "admin";
    case "host":
      return "owner";
  }
}

/**
 * Every host-side action, and the least role that may take it.
 *
 * ⚠ One table, read by the server that ENFORCES and by the client that decides which
 * buttons to show. Two copies of "who may finish" is how a panel offers a button the
 * server refuses — the failure `effectiveRole`'s duplication in coupling (5) exists to
 * prevent.
 * ⚠ The five host-only actions are §A3.4's: Manage can do everything the host can
 * EXCEPT finish, reopen, delete, change retention, and grant or revoke Manage.
 */
export const HUDDLE_ACTIONS = {
  addDocument: "manage",
  setDocumentStatus: "manage",
  reorderDocuments: "manage",
  renameDocument: "manage",
  invite: "manage",
  setRoleBelowManage: "manage",
  setMode: "manage",
  grantManage: "host",
  finish: "host",
  reopen: "host",
  setRetention: "host",
  delete: "host",
  /** §A3.3's per-Huddle switch. ⚠ Host only: turning it off re-opens invitees' roles to anyone who types their address. */
  requireVerification: "host",
  /** §63.14: choose who presents — "a Huddle fact, shown to everyone, not something an attendee can declare about themselves". */
  setPresenter: "manage",
} as const satisfies Record<string, HuddleRole>;
export type HuddleAction = keyof typeof HUDDLE_ACTIONS;

const RANK: Record<HuddleRole, number> = { view: 0, markup: 1, manage: 2, host: 3 };

/** May someone holding `role` take `action`? */
export function mayTake(role: HuddleRole, action: HuddleAction): boolean {
  return RANK[role] >= RANK[HUDDLE_ACTIONS[action]];
}

/**
 * May someone holding `role` write markups into a document with `status`, in a Huddle
 * in `state`? ⚠ The three gates are independent and ALL must pass: a Manage attendee
 * cannot mark up a `locked` document, and nobody can write while FINISHING — the freeze
 * is the whole point of finishing in two phases.
 */
export function mayMarkUp(role: HuddleRole, status: DocumentStatus, state: HuddleState): boolean {
  return state === "open" && status === "open" && RANK[role] >= RANK.markup;
}

/* ── retention ────────────────────────────────────────────────────────────── */

/**
 * Days after FINISHING that a Huddle is purged (owner, 2026-09-23: 30, changeable by the
 * host). `null` = keep until the host deletes it, offered on self-hosted (§A8).
 */
export const DEFAULT_RETENTION_DAYS = 30;
/** A ceiling so a typo cannot keep a Huddle for a century by accident. */
export const MAX_RETENTION_DAYS = 3650;
export const RetentionDaysSchema = z.number().int().min(1).max(MAX_RETENTION_DAYS).nullable();

/* ── HTTP: create ─────────────────────────────────────────────────────────── */

/**
 * `POST /huddles`.
 *
 * ⚠⚠ **Who may create (owner, 2026-09-23):** the server admin, or anyone the admin has
 * ADDED to the server as a host. On self-hosted an identity is a string the client
 * DECLARES, so an added host proves who they are with a secret: `hostCode` is either
 * the server's shared host code or the personal code the admin issued them. The admin
 * token travels as a header, never in this body. Cloud replaces the secret with a
 * signed-in identity when accounts exist.
 */
export const CreateHuddleRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    /** The creator's name or email — who the host IS, for display and the audit. */
    identity: z.string().trim().min(1).max(320),
    hostCode: z.string().min(1).max(200).optional(),
    mode: HuddleModeSchema.default("invite"),
    /** The role an open-mode joiner receives. ⚠ Never `manage`: code-only must not hand out invite rights. */
    openRole: z.enum(["view", "markup"]).default("markup"),
    /** Optional second factor beside the code. Hashed at rest; never echoed. */
    password: z.string().min(1).max(200).optional(),
    retentionDays: RetentionDaysSchema.default(DEFAULT_RETENTION_DAYS),
    /** §A3.3: invitees prove their address before they get their role. Needs email set up. */
    requireVerification: z.boolean().default(false),
  })
  .strict();
export type CreateHuddleRequest = z.infer<typeof CreateHuddleRequestSchema>;

/**
 * ⚠⚠ `code` and `hostKey` are shown ONCE — here — and only their hashes are stored.
 * A lost host key is recoverable only by the server admin (§A3.4). Redline keeps it in
 * its settings; that is what makes the creator the host on their next launch.
 */
export const CreateHuddleResponseSchema = z
  .object({
    huddleId: HuddleIdSchema,
    code: z.string().min(1),
    hostKey: z.string().min(1),
    state: HuddleStateSchema,
    round: z.number().int().min(1),
  })
  .strict();
export type CreateHuddleResponse = z.infer<typeof CreateHuddleResponseSchema>;

/** Why a create was refused. ⚠ Deliberately one reason: which secret was wrong is not the caller's business. */
export const CREATE_REFUSALS = ["not-a-host"] as const;
export const CreateRefusalSchema = z.object({ reason: z.enum(CREATE_REFUSALS) }).strict();

/* ── HTTP: join ───────────────────────────────────────────────────────────── */

/** `POST /huddles/join` (§A3.2). */
export const JoinHuddleRequestSchema = z
  .object({
    code: z.string().min(1).max(200),
    password: z.string().min(1).max(200).optional(),
    identity: z.string().trim().min(1).max(320),
    /** A device token from an earlier email verification (§A3.3). Absent = unverified. */
    verification: z.string().min(1).max(400).optional(),
    /**
     * §A3.3: "mail me a code". Answered 202 `{ codeSent: true }` — never a ticket — and
     * only for an INVITED address, only after the code and password were right, at most
     * once a minute and five times an hour.
     */
    sendVerificationCode: z.boolean().optional(),
    /** §A3.3: the 6-digit code from that mail. Right → a ticket AND a `deviceToken`, once. */
    verificationCode: z.string().regex(/^\s*\d{3}\s*\d{3}\s*$/).optional(),
    /**
     * The host key, when the HOST is joining their own Huddle.
     *
     * ⚠⚠ Added in step 3 because the spec left the host's own join unstated, and the
     * obvious answer is the dangerous one: matching `identity` against the stored host
     * would make hosting a CLAIM anyone could type. The host is whoever holds the key
     * (§A3.4), so the key is what makes a join a host join.
     */
    hostKey: z.string().min(1).max(200).optional(),
  })
  .strict();
export type JoinHuddleRequest = z.infer<typeof JoinHuddleRequestSchema>;

/** One document as a joiner is told about it. `removed` ones are omitted below Manage. */
export const HuddleDocumentSummarySchema = z
  .object({
    docId: HuddleDocIdSchema,
    name: z.string().min(1),
    status: DocumentStatusSchema,
    position: z.number().int().min(0),
    /** sha256 of the PDF — Redline compares its local file before downloading (ETag). */
    pdfHash: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().min(0),
    /**
     * The page count as the UPLOADER's Redline stated it (`?pages=` on the PUT). ⚠ A claim,
     * never parsed out of the PDF here: counting pages means parsing an untrusted file, and
     * object streams make a cheap scan unreliable. Display only; absent when not stated.
     */
    pages: z.number().int().min(1).optional(),
  })
  .strict();
export type HuddleDocumentSummary = z.infer<typeof HuddleDocumentSummarySchema>;

export const JoinHuddleResponseSchema = z
  .object({
    huddleId: HuddleIdSchema,
    /** HMAC ticket, TTL 10 min, for `hello.token` in every room of this Huddle. */
    ticket: z.string().min(1),
    role: HuddleRoleSchema,
    /** ⚠ Shown to everyone beside the name. `false` on self-hosted with no mail configured, always. */
    verified: z.boolean(),
    title: z.string().min(1),
    state: HuddleStateSchema,
    round: z.number().int().min(1),
    documents: z.array(HuddleDocumentSummarySchema),
    /**
     * §A3.3: returned ONCE, on the join that proved the address with a code. Redline keeps
     * it and sends it as `verification` on every later join. Stored as a hash; revoked when
     * the address is taken off the list.
     */
    deviceToken: z.string().min(1).optional(),
    /**
     * §63.5 "how many people are in it now": distinct people connected to the Huddle at
     * this moment, NOT counting the joiner. ⚠ True at the instant of the join and never
     * again — My Huddles rows are not connected, so Redline must show it as "when you last
     * looked", never as live. Nothing polls for it (owner rule: background dialling is the
     * "Check my Huddles in the background" switch's alone, and that check already joins).
     */
    othersHere: z.number().int().min(0).optional(),
    /**
     * §63.5 "the host": the name the Huddle's CREATOR declared when they started it.
     * ⚠⚠ **A declared name, not proof** — the same standing as any `identity` on a
     * self-hosted server. The person who actually holds the Host role is whoever presents
     * the host key, and in `attendees` that row is the one marked `role: "host"`; this
     * field is what a client can show when that person is NOT connected.
     * ⚠ Answered only on a SUCCESSFUL join, like `othersHere`: someone the Huddle refuses
     * learns nothing about who runs it.
     */
    host: z.string().min(1).optional(),
  })
  .strict();
export type JoinHuddleResponse = z.infer<typeof JoinHuddleResponseSchema>;

/**
 * Why a join was refused.
 *
 * ⚠⚠ **`bad-code` also covers "no such Huddle", and must answer identically** — a
 * distinguishable "not found" turns the join endpoint into a way to enumerate Huddles.
 * ⚠ The order follows `publishedLink.ts`'s rule: validity BEFORE password, so a wrong
 * code is never a password oracle. `purged` is the only refusal that means "this
 * existed", and it is answered only to a correct code (HTTP 410).
 */
export const JOIN_REFUSALS = [
  "bad-code", "password-required", "password-wrong", "not-invited", "purged",
  /* §A3.3 — the Huddle requires a proved address and none was presented; ask for a code. */
  "verification-required",
  /* A code that is wrong, expired or out of attempts; or a device token that is not (or no longer) valid. */
  "verification-failed",
  /* Codes are limited to one a minute and five an hour per address; the body carries `retryAt`. */
  "try-later",
  /* This server has no email set up, so it cannot send a code. */
  "verification-unavailable",
] as const;
export type JoinRefusal = (typeof JOIN_REFUSALS)[number];
export const JoinRefusalSchema = z.object({ reason: z.enum(JOIN_REFUSALS), retryAt: z.number().int().optional() }).strict();

/* ── wire: the two new server→client frames (additive — §A10) ────────────── */

export const HuddleAttendeeSchema = z
  .object({
    name: z.string().min(1),
    role: HuddleRoleSchema,
    /** ⚠ An unverified name is a CLAIM. Redline must show it as one (§A3.3). */
    verified: z.boolean(),
    /**
     * §63.5 "what they are looking at": the document (and page, 0-based, as the presence
     * frame says it) this person most recently said they are on. Derived from document-room
     * PRESENCE — a document that is merely open in a background tab does not count, because
     * Redline sends a page only for the document in front of the person.
     * ⚠ Omitted when the recipient may not see that document (a removed one, below Manage):
     * where somebody is looking is a second path to a document's existence.
     */
    looking: z.object({ docId: HuddleDocIdSchema, page: z.number().int().min(0).optional() }).strict().optional(),
  })
  .strict();
export type HuddleAttendee = z.infer<typeof HuddleAttendeeSchema>;

/**
 * Sent in the control room (`project:<huddleId>`) after `welcome` and on every change —
 * a document added, a status changed, somebody joined, the Huddle finished.
 *
 * ⚠ A separate frame rather than fields on `welcome`, because widening `welcome` changes
 * a frame every existing client already parses.
 * ⚠ `role` is the RECIPIENT's own role: roles are enforced per connection, and a role
 * change must reach a live connection without a reconnect (§A4).
 */
/* ── finishing: the round's artifacts (§A7) ───────────────────────────────── */

/** What an artifact is: a document with editable markups, a flattened one, or the summary report. */
export const HUDDLE_ARTIFACT_KINDS = ["annotated", "flattened", "report"] as const;
export const HuddleArtifactKindSchema = z.enum(HUDDLE_ARTIFACT_KINDS);

/**
 * An artifact's file name, as it is uploaded and later downloaded. ⚠ No path separator
 * and no leading dot, so a name can never climb out of its round's folder.
 */
export const HuddleArtifactNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._()+-]{0,127}$/).refine((n) => !n.includes(".."), "no '..'");

/**
 * The manifest the host's Redline posts to COMPLETE a finish (FINISHING → FINISHED).
 * ⚠⚠ The server checks every entry's `sha256` against the bytes it actually received for
 * that name; one it never received, or received different, keeps the Huddle FINISHING.
 * A manifest is a claim about files; the files are the proof.
 */
export const HuddleArtifactManifestSchema = z.object({
  artifacts: z.array(z.object({
    name: HuddleArtifactNameSchema,
    kind: HuddleArtifactKindSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
  }).strict()).max(2000).refine((a) => new Set(a.map((x) => x.name)).size === a.length, "artifact names must be unique"),
}).strict();
export type HuddleArtifactManifest = z.infer<typeof HuddleArtifactManifestSchema>;

/* ── the invite list and the mode (§A3.1, §A4) ────────────────────────────── */

/** Add someone to the invite list, or change their role. `manage` needs the HOST. */
export const HuddleInviteRequestSchema = z.object({
  email: z.string().trim().min(3).max(254),
  role: HuddleInviteRoleSchema,
  /**
   * The join code IN THE CLEAR, to put in the invite mail. ⚠ The server keeps only its
   * hash, so it cannot write the mail without it; it is checked against that hash and
   * never stored. Absent: no mail, and the reply says so.
   */
  code: z.string().min(1).max(200).optional(),
}).strict();

/**
 * Switch the mode, or the open-mode default role. ⚠ Open → Invite DISCONNECTS everyone
 * connected who is not on the list (§A3.1), so without `confirm: true` the server answers
 * 409 with `wouldDisconnect` — the names the host's Redline shows before they confirm.
 */
/**
 * §63.14 presenter mode. ⚠ Three requests, deliberately separate:
 * - choosing the presenter is Manage's (a Huddle fact);
 * - WHERE they are is posted only by the presenter themselves (docId + page — 0.7.3 follows
 *   the page; zoom and position are 0.7.5);
 * - following is each person's own switch — the server only COUNTS it, because "6 people
 *   are following you" changes how somebody drives a review. It never moves anyone's screen.
 */
export const SetPresenterRequestSchema = z
  .object({ identity: z.string().trim().min(1).max(320).nullable() })
  .strict();
export type SetPresenterRequest = z.infer<typeof SetPresenterRequestSchema>;
export const PRESENTER_VIEWPORT_FITS = ["page", "width", "custom"] as const;
export const PresenterViewportSchema = z
  .object({
    zoom: z.number().finite().positive().max(64).optional(),
    x: z.number().finite().min(-1e6).max(1e6).optional(),
    y: z.number().finite().min(-1e6).max(1e6).optional(),
    fit: z.enum(PRESENTER_VIEWPORT_FITS).optional(),
  })
  .strict();
export type PresenterViewport = z.infer<typeof PresenterViewportSchema>;
export const PresenterAtRequestSchema = z
  .object({
    docId: HuddleDocIdSchema,
    page: z.number().int().min(0).max(100_000),
    viewport: PresenterViewportSchema.optional(),
  })
  .strict();
export type PresenterAtRequest = z.infer<typeof PresenterAtRequestSchema>;
export const FollowRequestSchema = z.object({ following: z.boolean() }).strict();
export type FollowRequest = z.infer<typeof FollowRequestSchema>;

export const HuddleModeRequestSchema = z.object({
  mode: HuddleModeSchema,
  openRole: z.enum(["view", "markup"]).optional(),
  confirm: z.boolean().optional(),
}).strict();

/* ── download links for a finished round (§A9.2) ──────────────────────────── */

/** A Huddle download link's target: ONE artifact of ONE round. */
export const huddleLinkTarget = (huddleId: string, round: number, name: string): string => `huddle:${huddleId}/round-${round}/${name}`;
export function parseHuddleLinkTarget(target: string): { huddleId: string; round: number; name: string } | null {
  const m = /^huddle:(h-[a-z2-7]{16})\/round-([1-9][0-9]{0,5})\/(.+)$/.exec(target);
  if (!m || !HuddleArtifactNameSchema.safeParse(m[3]).success) return null;
  return { huddleId: m[1]!, round: Number(m[2]), name: m[3]! };
}

/**
 * The host mints download links for a FINISHED round: one per (recipient, artifact).
 * `artifacts` defaults to every artifact in the round's manifest; `round` to the current.
 */
export const MintHuddleLinksRequestSchema = z.object({
  recipients: z.array(z.string().trim().min(1).max(320)).min(1).max(200),
  round: z.number().int().min(1).optional(),
  artifacts: z.array(HuddleArtifactNameSchema).min(1).max(2000).optional(),
  /** Mail each recipient THEIR links (§A9.2) — only to an address the server may mail. */
  send: z.boolean().optional(),
}).strict();

/** Reopen, optionally telling the invitees — which needs the join code in the clear. */
export const ReopenHuddleRequestSchema = z.object({
  code: z.string().min(1).max(200).optional(),
  send: z.boolean().optional(),
}).strict();

export const HuddleStateFrameSchema = z
  .object({
    t: z.literal("huddleState"),
    huddleId: HuddleIdSchema,
    title: z.string().min(1),
    state: HuddleStateSchema,
    round: z.number().int().min(1),
    role: HuddleRoleSchema,
    mode: HuddleModeSchema,
    documents: z.array(
      z
        .object({
          docId: HuddleDocIdSchema,
          name: z.string().min(1),
          status: DocumentStatusSchema,
          position: z.number().int().min(0),
          /** §63.5 — the uploader's stated page count (see `HuddleDocumentSummarySchema.pages`). */
          pages: z.number().int().min(1).optional(),
          /**
           * §63.5 — live markups in the document's room NOW; a deleted markup does not count.
           * ⚠ Coalesced: a count change reaches recipients at most twice a second.
           */
          markups: z.number().int().min(0).optional(),
          /** §63.5 "who is looking at it" — the same people whose `looking` names this document. */
          viewers: z.array(z.string().min(1)).optional(),
        })
        .strict(),
    ),
    attendees: z.array(HuddleAttendeeSchema),
    /** §63.5 — the creator's declared name; see `JoinHuddleResponseSchema.host`. Absent: an older server. */
    host: z.string().min(1).optional(),
    /** Epoch ms the Huddle will be purged, when finished with a retention; absent otherwise. */
    purgeAt: z.number().int().positive().optional(),
    /**
     * §63.14 — who presents, where they are (once they have said), and how many follow them.
     * Absent when nobody presents. ⚠ Held in memory: a server restart ends the presentation.
     */
    presenter: z
      .object({
        name: z.string().min(1),
        docId: HuddleDocIdSchema.optional(),
        page: z.number().int().min(0).optional(),
        viewport: PresenterViewportSchema.optional(),
        followers: z.number().int().min(0),
      })
      .strict()
      .optional(),
  })
  .strict();
export type HuddleStateFrame = z.infer<typeof HuddleStateFrameSchema>;

/**
 * Sent in a DOCUMENT room when it becomes read-only or writable again — the Huddle
 * finished, the document was locked, or the host reopened. ⚠ It tells a LIVE client
 * without a reconnect; the refusal of an op in flight (`huddle_finished` /
 * `document_locked`) is the enforcement, this is the explanation.
 */
export const ROOM_READONLY_REASONS = ["finished", "finishing", "locked", "removed"] as const;
export const RoomStateFrameSchema = z
  .object({
    t: z.literal("roomState"),
    readOnly: z.boolean(),
    /** Present when `readOnly`; absent when the room became writable again. */
    reason: z.enum(ROOM_READONLY_REASONS).optional(),
  })
  .strict();
export type RoomStateFrame = z.infer<typeof RoomStateFrameSchema>;

/**
 * The error codes a Huddle adds to `messages.ts`'s set (§A10). ⚠ Both mirrors declare
 * `code` as a plain string on purpose, so these parse on an older client; whether a
 * refusal is fatal is the wire's `fatal` flag, never the code.
 */
export const HUDDLE_ERROR_CODES = ["huddle_finished", "huddle_purged", "document_locked"] as const;
