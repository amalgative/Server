/**
 * Creating and joining Huddles on a self-hosted server — `docs/HUDDLE.md` §A3, §A11 step 3.
 *
 * Kept out of `server.ts` so every rule here is tested directly, without a socket. The
 * server wires three things to it: `POST /huddles`, `POST /huddles/join`, and the
 * authorizer's Huddle branch (`admitToRoom`).
 *
 * ## ⚠⚠ The four secrets, and why each is a HASH at rest
 *
 * | Secret | Who holds it | Proves |
 * |---|---|---|
 * | join **code** | everyone invited | "I was given this Huddle" |
 * | **password** (optional) | the same people, told separately | a second factor beside the code |
 * | **host key** | the creator's Redline, shown once | "I am this Huddle's host" |
 * | **personal host code** | someone the admin added, shown once | "I may CREATE Huddles here" |
 *
 * All four are stored as scrypt hashes, so a copied database opens nothing. The code
 * additionally has a keyed LOOKUP (HMAC of the code) so a join finds its Huddle in one
 * probe instead of trying every Huddle's scrypt hash in turn.
 *
 * ## ⚠⚠ What an identity is worth here — unchanged by this file, and it must not look changed
 *
 * `identity` is a string the joiner TYPES. On self-hosted with no email configured, an
 * invite list is a list of NAMES: anyone holding the code (and password) who types an
 * invited address receives that person's role. Nothing on this server can tell. The
 * ticket carries `verified: false` so Redline shows the name as a claim (§A3.3).
 * The host is the one exception, because the host is proven by the host KEY, never by
 * the name.
 *
 * ## ⚠ Tickets are Huddle tickets, and cannot be confused with cloud ones
 *
 * The same HMAC construction as `@amalgative/licensing`'s connect ticket, but a
 * **separate secret** and a **`kind: "huddle"` tag**. Cloud tickets carry metering
 * fields (tenant, seats) a Huddle has no use for; sharing the secret would make a
 * ticket minted for one purpose verify for the other.
 */

import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CreateHuddleRequestSchema,
  DocumentStatusSchema,
  HuddleArtifactManifestSchema,
  HuddleArtifactNameSchema,
  HuddleInviteRequestSchema,
  HuddleModeRequestSchema,
  SetPresenterRequestSchema,
  PresenterAtRequestSchema,
  type PresenterViewport,
  FollowRequestSchema,
  MintHuddleLinksRequestSchema,
  ReopenHuddleRequestSchema,
  PublishedLinkSchema,
  hashSecret as linkHash,
  huddleLinkTarget,
  linkVerdict,
  parseHuddleLinkTarget,
  type LinkRefusal,
  RetentionDaysSchema,
  HuddleDocIdSchema,
  JoinHuddleRequestSchema,
  HuddleChatPostRequestSchema,
  mayTake,
  parseRoomId,
  type ChatMessage,
  type ErrorCode,
  huddleIdOfRoom,
  huddleRoleToManageRole,
  isWellFormedHuddleRoom,
  serverRole,
  type CreateHuddleResponse,
  type DocumentStatus,
  type HuddleDocumentSummary,
  type HuddleRole,
  type HuddleStateFrame,
  type JoinHuddleResponse,
  type RoomSnapshot,
  type ServerMsg,
  type WireRole,
} from "@amalgative/protocol";
import {
  hasChatStore,
  huddleBlobPrefix,
  huddleControlRoom,
  huddleDocumentRoom,
  huddleLinkPrefix,
  isRoomOfHuddle,
  type HuddleCapableStore,
  type HuddleDocumentRecord,
  type HuddleRecord,
  type PublishedLinkStore,
} from "@amalgative/storage";

const DAY_MS = 86_400_000;

/** Where a round's frozen snapshot of one document lives (§A5). Written ONCE, at finish. */
export const roundSnapshotKey = (huddleId: string, round: number, docId: string): string =>
  `${huddleBlobPrefix(huddleId)}round-${round}/${docId}.snapshot.json`;
/** Where a round's uploaded artifact lives (§A7). */
export const roundArtifactKey = (huddleId: string, round: number, name: string): string =>
  `${huddleBlobPrefix(huddleId)}round-${round}/artifacts/${name}`;

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;

/** A ticket lives ten minutes and is re-minted by joining again (§A3.2). */
export const HUDDLE_TICKET_TTL_MS = 10 * 60_000;

import {
  buildFinished,
  buildInvite,
  buildPurgeWarning,
  buildReopened,
  buildVerificationCode,
  checkVerificationCode,
  isMailbox,
  mailEvent,
  mayMail,
  mayResendVerification,
  newVerificationCode,
  type Built,
  type MailPurpose,
  type Mailer,
} from "./mail.ts";

/* ── secrets ───────────────────────────────────────────────────────────────── */

/**
 * scrypt, N=2^14 r=8 p=1, 32-byte key, 16-byte salt — stored as
 * `scrypt$16384$8$1$<salt b64>$<hash b64>` so the parameters travel with the hash and
 * can be raised later without invalidating what is stored.
 */
export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** ⚠ Constant-time. A byte-by-byte compare leaks the prefix to anyone who can time it. */
export async function secretMatches(secret: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const want = Buffer.from(keyB64!, "base64");
  const got = await scrypt(secret, Buffer.from(saltB64!, "base64"), want.length, { N: Number(n), r: Number(r), p: Number(p) });
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Codes are 12 characters from an alphabet with no look-alikes (no 0/O, 1/I/L), shown
 * as `XXXX-XXXX-XXXX` — about 58 bits, rate-limited per source address on the join.
 * ⚠ Normalised before use: a person reading a code aloud or pasting it with spaces must
 * not get `bad-code` for their own correct code.
 */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function newCode(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}
export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export function newHuddleId(random: (n: number) => Buffer = randomBytes): string {
  const bytes = random(16);
  let s = "";
  for (let i = 0; i < 16; i++) s += BASE32[bytes[i]! % 32];
  return `h-${s}`;
}

/** Identities compare case-insensitively and without surrounding space — they are usually emails. */
export const normaliseIdentity = (s: string): string => s.trim().toLowerCase();

/* ── tickets ───────────────────────────────────────────────────────────────── */

export interface HuddleTicketClaims {
  kind: "huddle";
  v: 1;
  huddleId: string;
  identity: string;
  role: HuddleRole;
  verified: boolean;
  exp: number;
}

function sign(secret: string, claims: HuddleTicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8");
  const sig = createHmac("sha256", secret).update(body).digest();
  return `${body.toString("base64url")}.${sig.toString("base64url")}`;
}

export type TicketCheck = { ok: true; claims: HuddleTicketClaims } | { ok: false; reason: string };

export function checkHuddleTicket(secret: string, token: string, now: number): TicketCheck {
  const dot = token.indexOf(".");
  if (dot < 1) return { ok: false, reason: "no huddle ticket" };
  const body = Buffer.from(token.slice(0, dot), "base64url");
  const sig = Buffer.from(token.slice(dot + 1), "base64url");
  const want = createHmac("sha256", secret).update(body).digest();
  if (sig.length !== want.length || !timingSafeEqual(sig, want)) return { ok: false, reason: "bad huddle ticket" };
  let c: HuddleTicketClaims;
  try {
    c = JSON.parse(body.toString("utf8")) as HuddleTicketClaims;
  } catch {
    return { ok: false, reason: "bad huddle ticket" };
  }
  /* ⚠ The tag is checked AFTER the signature, so it can never be a way to make an
     unsigned body look like a ticket — only a way to refuse a signed one for the wrong job. */
  if (c.kind !== "huddle" || c.v !== 1) return { ok: false, reason: "not a huddle ticket" };
  if (!(c.exp > now)) return { ok: false, reason: "huddle ticket expired — join again" };
  return { ok: true, claims: c };
}

/** A Huddle role as the wire's four (§A4). Manage becomes `editor`, by `serverRole`'s own down-mapping. */
export const wireRoleOf = (role: HuddleRole): WireRole => serverRole(huddleRoleToManageRole(role));

/* ── the service ───────────────────────────────────────────────────────────── */

/** What the authorizer attaches to a Huddle connection, handed back by ws-host's `onJoin`. */
export interface HuddleContext {
  kind: "huddle";
  huddleId: string;
  room: string;
  identity: string;
  role: HuddleRole;
  verified: boolean;
}
const isHuddleContext = (c: unknown): c is HuddleContext => typeof c === "object" && c !== null && (c as { kind?: unknown }).kind === "huddle";

/** One connected person, as the live registry holds them. */
interface Sub {
  send(msg: ServerMsg): void;
  identity: string;
  /** The role at ADMISSION. ⚠ Only `host` is final (the host key proved it); every other
   *  role is re-resolved from the invite list whenever it matters — see `currentRole`. */
  role: HuddleRole;
  verified: boolean;
  clientId: string;
  room: string;
  /**
   * §63.5, DOCUMENT rooms only: the page this connection's presence last named (0-based),
   * and when that last CHANGED — how "what they are looking at" picks between two open
   * documents. Absent page = the document is open but not in front of them.
   */
  page?: number;
  pageAt?: number;
}

/**
 * §63.5's counts reach recipients at most this often per Huddle. ⚠ Markups arrive in bursts
 * (a paste of forty, an undo of a group) and presence at the cursor's rate, while every push
 * builds one frame PER RECIPIENT — so count changes are coalesced here, and a structural
 * change (a document added, a role changed) still goes out at once and carries fresh counts.
 */
export const COUNTS_MIN_INTERVAL_MS = 500;

export interface HuddleServiceDeps {
  store: HuddleCapableStore;
  /** 32+ random bytes, persisted by the server (see `loadOrCreateHuddleSecret`). */
  secret: string;
  /** `AMED_HOST_CODE` — a shared code any holder may create with. Empty = none. */
  hostCode: string;
  now?: () => number;
  random?: (n: number) => Buffer;
  /**
   * The live rooms — the server's `RoomManager`. Finishing reads a live room's snapshot
   * from here (the stored one may be behind it), and deleting drops the rooms unsaved.
   * Absent in unit tests that never finish or delete.
   */
  /**
   * Where download links live (§A9.2) — the server's published-link store, and the
   * workspace they are listed under. Absent: minting answers 501.
   */
  links?: { store: PublishedLinkStore; workspaceId: string };
  /** `AMED_PUBLIC_URL`, validated. Present: a minted link comes back as a full URL too. */
  publicUrl?: string | null;
  /** Huddle mail (§A9). Absent or disabled: every mail becomes copyable text in the reply. */
  mailer?: Mailer;
  /**
   * Told when a round reaches FINISHED — the Plan Room attaches that round's markups to the
   * versions it reviewed (`docs/PLANROOM.md` §9 step 8, `spec.md` §64.4). ⚠ A callback, so
   * this file never imports the Plan Room; and ⚠ its failure never fails the finish — the
   * Plan Room can attach again later, idempotently.
   */
  onFinished?: (huddleId: string, round: number) => Promise<unknown> | void;
  rooms?: {
    liveSnapshot(roomId: string): RoomSnapshot | null;
    discardWhere(pred: (roomId: string) => boolean, message: string, code?: "huddle_purged"): string[];
    /** Disconnect one member (fatal `unauthorized`) — for someone removed from the Huddle. */
    kick(roomId: string, clientId: string): boolean;
    /**
     * §63.5 — a LIVE room's markup count and roster (for each member's presence `page`);
     * `null` when the room is not loaded. Optional so a unit test's fake need not count.
     */
    liveCounts?(roomId: string): { markups: number; roster: { clientId: string; presence: { page?: number } }[] } | null;
  };
}

export type Reply = { status: number; body: unknown };

export function createHuddleService(deps: HuddleServiceDeps) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const lookupOf = (code: string) => createHmac("sha256", deps.secret).update(`code:${normaliseCode(code)}`).digest("hex");
  /* A real scrypt hash of nothing, so a join for a code that matches no Huddle costs the
     same work as one that does — a fast "no" is itself an answer to "does this exist?". */
  const dummyHash = hashSecret(randomBytes(16).toString("hex"));

  /**
   * May this caller create? The admin always; otherwise a secret that proves it —
   * the shared host code, or the personal code the admin issued to THIS identity.
   * ⚠ One refusal for every failure: which secret was wrong is not the caller's business.
   */
  async function mayCreate(identity: string, hostCode: string | undefined, admin: boolean): Promise<boolean> {
    if (admin) return true;
    if (!hostCode) return false;
    if (deps.hostCode) {
      const a = Buffer.from(normaliseCode(hostCode));
      const b = Buffer.from(normaliseCode(deps.hostCode));
      if (a.length === b.length && timingSafeEqual(a, b)) return true;
    }
    const host = await deps.store.getHuddleHost(normaliseIdentity(identity));
    return host ? secretMatches(normaliseCode(hostCode), host.codeHash) : false;
  }

  async function create(raw: unknown, opts: { admin: boolean }): Promise<Reply> {
    const parsed = CreateHuddleRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: 400, body: { error: "bad request", issues: parsed.error.issues.map((i) => i.path.join(".")) } };
    const req = parsed.data;
    if (!(await mayCreate(req.identity, req.hostCode, opts.admin))) return { status: 403, body: { reason: "not-a-host" } };
    if (req.requireVerification && !deps.mailer?.enabled) return { status: 400, body: { reason: "requiring verification needs email set up on this server (AMED_SMTP_URL)" } };

    const t = now();
    const code = newCode(random);
    const hostKey = random(32).toString("base64url");
    const rec: HuddleRecord = {
      id: newHuddleId(random),
      title: req.title,
      host: normaliseIdentity(req.identity),
      hostKeyHash: await hashSecret(hostKey),
      mode: req.mode,
      openRole: req.openRole,
      codeHash: await hashSecret(normaliseCode(code)),
      codeLookup: lookupOf(code),
      ...(req.password ? { passwordHash: await hashSecret(req.password) } : {}),
      state: "open",
      round: 1,
      retentionDays: req.retentionDays,
      ...(req.requireVerification ? { requireVerification: true } : {}),
      createdAt: t,
      updatedAt: t,
    };
    await deps.store.createHuddle(rec);
    await deps.store.putHuddleRound({ huddleId: rec.id, round: 1, openedAt: t });
    await deps.store.appendHuddleEvent({ huddleId: rec.id, at: t, who: rec.host, what: "create", detail: opts.admin ? "by admin" : undefined });
    const out: CreateHuddleResponse = { huddleId: rec.id, code, hostKey, state: "open", round: 1 };
    return { status: 201, body: out };
  }

  /**
   * ⚠⚠ The ORDER of these refusals is the design (§A3.2, `publishedLink.ts`'s rule):
   * validity before password, and a code that matches nothing answers exactly like a
   * wrong one. Only a CORRECT code can learn that a password exists or that the Huddle
   * was purged.
   */
  async function join(raw: unknown): Promise<Reply> {
    const parsed = JoinHuddleRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: 400, body: { error: "bad request" } };
    const req = parsed.data;

    const h = await deps.store.findHuddleByCodeLookup(lookupOf(req.code));
    if (!h) {
      await secretMatches("x", await dummyHash);
      return { status: 401, body: { reason: "bad-code" } };
    }
    /* Defence in depth: the lookup found it, the scrypt hash must agree. */
    if (!(await secretMatches(normaliseCode(req.code), h.codeHash))) return { status: 401, body: { reason: "bad-code" } };
    if (h.state === "purged") return { status: 410, body: { reason: "purged" } };
    if (h.passwordHash) {
      if (!req.password) return { status: 401, body: { reason: "password-required" } };
      if (!(await secretMatches(req.password, h.passwordHash))) return { status: 401, body: { reason: "password-wrong" } };
    }

    const identity = normaliseIdentity(req.identity);
    const t = now();
    let role: HuddleRole;
    let verified = false;
    let deviceToken: string | undefined;
    if (req.hostKey && (await secretMatches(req.hostKey, h.hostKeyHash))) {
      role = "host";
    } else {
      const invites = await deps.store.listHuddleInvites(h.id);
      const invite = invites.find((i) => i.email === identity);
      if (invite) role = invite.role;
      else if (h.mode === "open") role = h.openRole;
      else return { status: 401, body: { reason: "not-invited" } };

      /* §A3.3. ⚠ Everything below runs only AFTER the code and the password were right, so
         nobody without them can make this server send mail. */
      if (req.sendVerificationCode) return sendCode(h, identity, invites, t);
      if (req.verificationCode !== undefined) {
        if (!invite) return { status: 401, body: { reason: "verification-failed" } };
        const v = await deps.store.getVerification(h.id, identity);
        if (!v?.challenge) return { status: 401, body: { reason: "verification-failed" } };
        const check = checkVerificationCode(v.challenge, { secret: deps.secret, huddleId: h.id, email: identity, attempt: req.verificationCode, now: t });
        /* ⚠ The used or spent challenge is written back FIRST — a code works once, and five
           guesses are five however they are interleaved. */
        const { challenge: _old, ...rest } = v;
        await deps.store.putVerification(check.ok || !check.challenge ? rest : { ...rest, challenge: check.challenge });
        if (!check.ok) return { status: 401, body: { reason: "verification-failed" } };
        await deps.store.putHuddleInvite({ ...invite, verifiedAt: t });
        deviceToken = random(32).toString("base64url");
        await deps.store.putDeviceToken({ tokenHash: linkHash(deviceToken), huddleId: h.id, email: identity, createdAt: t });
        await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: identity, what: "verified", detail: "code" });
        verified = true;
      } else if (req.verification !== undefined) {
        const tok = await deps.store.findDeviceToken(linkHash(req.verification));
        /* ⚠ Bound to THIS Huddle and THIS address, and dead once revoked. */
        if (!invite || !tok || tok.revokedAt !== undefined || tok.huddleId !== h.id || tok.email !== identity) {
          return { status: 401, body: { reason: "verification-failed" } };
        }
        verified = true;
      }
      /* The switch governs roles that come from the LIST. An open-mode walk-in is never
         mailed (owner, 2026-09-23), so requiring it of them would just be invite mode. */
      if (invite && h.requireVerification && !verified) return { status: 401, body: { reason: "verification-required" } };
    }

    const ticket = sign(deps.secret, { kind: "huddle", v: 1, huddleId: h.id, identity, role, verified, exp: t + HUDDLE_TICKET_TTL_MS });
    const seesRemoved = role === "manage" || role === "host";
    const documents: HuddleDocumentSummary[] = (await deps.store.listHuddleDocuments(h.id))
      .filter((d) => seesRemoved || d.status !== "removed")
      .map((d) => ({ docId: d.docId, name: d.name, status: d.status, position: d.position, pdfHash: d.pdfHash, bytes: d.bytes, ...(d.pages ? { pages: d.pages } : {}) }));
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: identity, what: "join", detail: role });
    /* §63.5 — who is here at this instant, not counting the joiner (another window of theirs
       is still them). ⚠ Answered only on a SUCCESSFUL join, so it is never an answer to
       someone the Huddle refuses. */
    const othersHere = new Set([...(controlSubs.get(h.id) ?? [])].map((x) => x.identity).filter((x) => x !== identity)).size;
    /* §63.5 "the host" — the creator's declared name. ⚠ Only here, after every refusal above
       has had its chance: a join that fails must not say who runs the Huddle. */
    const out: JoinHuddleResponse = { huddleId: h.id, ticket, role, verified, title: h.title, state: h.state, round: h.round, documents, othersHere, ...(h.host ? { host: h.host } : {}), ...(deviceToken ? { deviceToken } : {}) };
    return { status: 200, body: out };
  }

  /* ── mail (§A9) ──────────────────────────────────────────────────────────── */

  /** What happened to one mail, as a reply reports it. `text` is there to COPY when it was not sent. */
  type MailOutcome = { to: string; sent: true } | { to: string; sent: false; reason: string; text?: string; subject?: string };

  /**
   * Send one mail the ONLY way this server sends Huddle mail: `mayMail` on stored facts,
   * then the builder, then the mailer, then the audit line. ⚠ When it is not sent — mail
   * off, a refused address, no `AMED_PUBLIC_URL` — the built text comes back so the host's
   * Redline can show it for copying: the feature degrades, it never pretends (§A9.2).
   */
  async function mailOne(h: HuddleRecord, to: string, purpose: MailPurpose, built: Built): Promise<MailOutcome> {
    if (!built.ok) return { to, sent: false, reason: built.error };
    const copy = { text: built.mail.text, subject: built.mail.subject };
    const invites = await deps.store.listHuddleInvites(h.id);
    const permit = mayMail(to, purpose, { invites, verifiedAttendees: [], hostEmail: isMailbox(h.host) ? h.host : null });
    if (!permit.ok) return { to, sent: false, reason: permit.message, ...copy };
    if (!deps.mailer?.enabled) return { to, sent: false, reason: "email is not set up on this server", ...copy };
    const result = await deps.mailer.send({ permit: permit.permit, mail: built.mail });
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: now(), who: "server", ...mailEvent(purpose, to, result) });
    return result.ok ? { to, sent: true } : { to, sent: false, reason: result.error, ...copy };
  }

  /**
   * §A3.3: mail an INVITED address a 6-digit code. ⚠ Only the invite list — never an
   * open-mode walk-in (owner, 2026-09-23) — and at most once a minute, five times an hour.
   * The code is never stored, only a keyed hash; and never returned, only mailed.
   */
  async function sendCode(h: HuddleRecord, identity: string, invites: readonly { email: string; verifiedAt?: number }[], t: number): Promise<Reply> {
    if (!deps.mailer?.enabled) return { status: 503, body: { reason: "verification-unavailable" } };
    const permit = mayMail(identity, "verification", { invites, verifiedAttendees: [] });
    if (!permit.ok) return { status: 401, body: { reason: "not-invited" } };
    const prior = (await deps.store.getVerification(h.id, identity)) ?? { huddleId: h.id, email: identity, sends: [] };
    const recent = prior.sends.filter((s) => s > t - 3_600_000);
    const may = mayResendVerification(recent, t);
    if (!may.ok) return { status: 429, body: { reason: "try-later", retryAt: may.retryAt } };
    const { code, challenge } = newVerificationCode({ secret: deps.secret, huddleId: h.id, email: identity, now: t });
    const built = buildVerificationCode({ title: h.title, code });
    if (!built.ok) return { status: 500, body: { error: "internal" } };
    /* ⚠ The send is COUNTED before it is attempted, so a relay that fails slowly cannot be
       used to send unlimited codes. */
    await deps.store.putVerification({ huddleId: h.id, email: identity, challenge, sends: [...recent, t] });
    const result = await deps.mailer.send({ permit: permit.permit, mail: built.mail });
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: "server", ...mailEvent("verification", identity, result) });
    if (!result.ok) return { status: 503, body: { reason: "verification-unavailable" } };
    return { status: 202, body: { codeSent: true } };
  }

  /**
   * The purge warning (§A8): to the host, once, within three days of `purgeAt`. The
   * server calls this hourly. ⚠ "Once" is per DATE — an event records the `purgeAt` it
   * warned about, so a host who moves the date is warned again about the new one, and a
   * host who is not moved is not mailed every hour for three days.
   */
  async function warnPurges(): Promise<number> {
    if (closing || !deps.mailer?.enabled) return 0;
    const t = now();
    let sent = 0;
    for (const h of await deps.store.listHuddles()) {
      if (h.state !== "finished" || h.purgeAt === undefined || h.purgeAt <= t || h.purgeAt - t > 3 * DAY_MS) continue;
      const marker = String(h.purgeAt);
      if ((await deps.store.listHuddleEvents(h.id)).some((e) => e.what === "purge-warning" && e.detail === marker)) continue;
      if (!isMailbox(h.host)) continue; // the host gave a name, not an address — nobody to warn
      const r = await mailOne(h, h.host, "purgeWarning", buildPurgeWarning({ title: h.title, purgeAt: h.purgeAt }));
      if (!r.sent) continue; // tried again next hour
      await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: "server", what: "purge-warning", detail: marker });
      sent++;
    }
    return sent;
  }

  /** §A3.3's switch — host only, and only where mail can deliver a code. */
  async function setVerification(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "requireVerification");
    if (!g.ok) return g.reply;
    const required = (a.body as { required?: unknown } | null)?.required;
    if (typeof required !== "boolean") return { status: 400, body: { reason: "required is true or false" } };
    if (required && !deps.mailer?.enabled) return { status: 400, body: { reason: "requiring verification needs email set up on this server (AMED_SMTP_URL)" } };
    const { requireVerification: _old, ...rest } = g.h;
    await deps.store.updateHuddle({ ...rest, ...(required ? { requireVerification: true } : {}), updatedAt: now() });
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: now(), who: g.claims.identity, what: "require-verification", detail: String(required) });
    return { status: 200, body: { requireVerification: required } };
  }

  /**
   * The authorizer's Huddle branch. Given a room that claims a Huddle's id, decide
   * admission from the ticket ALONE.
   *
   * ⚠⚠ Returns null only when the room is NOT a Huddle's — the caller then falls
   * through to the ordinary join-code path. For every Huddle room it returns a verdict,
   * so the server-wide join code can never open one.
   */
  async function admitToRoom(token: string | undefined, room: string): Promise<null | { ok: true; role: WireRole; identity: string; context: HuddleContext } | { ok: false; message: string }> {
    const huddleId = huddleIdOfRoom(room);
    if (!huddleId) return null;
    if (!isWellFormedHuddleRoom(room)) return { ok: false, message: "not a room this Huddle can have" };
    const t = checkHuddleTicket(deps.secret, token ?? "", now());
    if (!t.ok) return { ok: false, message: t.reason };
    if (t.claims.huddleId !== huddleId) return { ok: false, message: "this ticket is for a different Huddle" };
    const h = await deps.store.getHuddle(huddleId);
    if (!h || h.state === "purged") return { ok: false, message: "this Huddle no longer exists" };
    /*
     * ⚠⚠ A document room must be a DOCUMENT OF THIS HUDDLE. Step 3 admitted any
     * well-formed `doc:<huddle>/<anything>`, so a ticket holder could open a room for a
     * document nobody added and write markups into it — a phantom sheet no one can see
     * in the Huddle's list, archived with nothing to render it against. Found while
     * specifying step 4; asserted in `huddle.e2e.test.ts`.
     */
    const role = await currentRole(h, t.claims.identity, t.claims.role === "host");
    if (!role) return { ok: false, message: "you are no longer in this Huddle" };
    const r = parseRoomId(room);
    if (r?.scope === "doc") {
      const doc = (await deps.store.listHuddleDocuments(huddleId)).find((d) => d.docId === r.docId);
      if (!doc) return { ok: false, message: "there is no such document in this Huddle" };
      if (doc.status === "removed" && !mayTake(role, "setDocumentStatus")) {
        return { ok: false, message: "this document was removed from the Huddle" };
      }
    }
    return {
      ok: true,
      role: wireRoleOf(role),
      identity: t.claims.identity,
      context: { kind: "huddle", huddleId, room, identity: t.claims.identity, role, verified: t.claims.verified },
    };
  }

  /* ── live state: who is connected, and what each of them must be told ──────── */

  /** Everyone connected to a Huddle's CONTROL room, and everyone in each DOCUMENT room. */
  const controlSubs = new Map<string, Set<Sub>>();
  const roomSubs = new Map<string, Set<Sub>>();
  /**
   * §63.14 — who presents in each Huddle, where they are, and who follows them. ⚠ In memory,
   * on purpose: a presentation is a live fact of the meeting, and a restart ending it is
   * honest; persisting "Ann is presenting" past her leaving would not be.
   */
  const presenting = new Map<
    string,
    { name: string; docId?: string; page?: number; viewport?: PresenterViewport; followers: Set<string> }
  >();

  /**
   * §63.5 — the counts, computed ONCE per push and shared by every recipient's frame (each
   * frame then drops what its recipient may not see). Markups come from the live room when
   * it is loaded, else from its stored snapshot — read once and remembered until the next op
   * in that room, since a room nobody is in cannot change.
   */
  const storedMarkups = new Map<string, number>();
  interface Counts {
    markups: Map<string, number>;
    /** identity → the document (and page) they most recently said they are on. */
    looking: Map<string, { docId: string; page: number; at: number }>;
  }
  async function countsFor(huddleId: string, docs: readonly HuddleDocumentRecord[]): Promise<Counts> {
    const markups = new Map<string, number>();
    for (const d of docs) {
      const room = huddleDocumentRoom(huddleId, d.docId);
      const live = deps.rooms?.liveCounts?.(room);
      if (live) {
        markups.set(d.docId, live.markups);
        storedMarkups.set(room, live.markups);
        continue;
      }
      let n = storedMarkups.get(room);
      if (n === undefined) {
        const snap = await deps.store.loadSnapshot(room);
        n = snap ? Object.values(snap.markups).reduce((sum, list) => sum + list.length, 0) : 0;
        storedMarkups.set(room, n);
      }
      markups.set(d.docId, n);
    }
    const looking = new Map<string, { docId: string; page: number; at: number }>();
    const prefix = `doc:${huddleId}/`;
    for (const [room, set] of roomSubs) {
      if (!room.startsWith(prefix)) continue;
      const docId = room.slice(prefix.length);
      for (const sub of set) {
        if (sub.page === undefined) continue;
        const prev = looking.get(sub.identity);
        if (!prev || (sub.pageAt ?? 0) > prev.at) looking.set(sub.identity, { docId, page: sub.page, at: sub.pageAt ?? 0 });
      }
    }
    return { markups, looking };
  }

  /**
   * One person's view of a Huddle, as the `huddleState` frame says it.
   *
   * ⚠⚠ Built PER RECIPIENT, never once for the room: `role` is the recipient's own, and a
   * removed document is listed for Manage and the host but not for anyone else. A frame
   * built once and broadcast would tell a Markup attendee about a document the server
   * refuses to show them — the same "second path to the same data" coupling (6) exists
   * to prevent. ⚠⚠ The §63.5 counts obey the same rule: a hidden document's count, its
   * viewers, and anybody's `looking` at it are all left out — where somebody is looking is
   * itself a path to the document's existence.
   */
  function stateFor(h: HuddleRecord, allDocs: readonly HuddleDocumentRecord[], counts: Counts, role: HuddleRole): HuddleStateFrame {
    const seesRemoved = mayTake(role, "setDocumentStatus");
    const visible = allDocs.filter((d) => seesRemoved || d.status !== "removed");
    const shown = new Set(visible.map((d) => d.docId));
    const lookingOf = (identity: string) => {
      const l = counts.looking.get(identity);
      return l && shown.has(l.docId) ? { docId: l.docId, page: l.page } : undefined;
    };
    const viewersOf = (docId: string) => [...counts.looking].filter(([, l]) => l.docId === docId).map(([who]) => who).sort();
    const documents = visible.map((d) => ({
      docId: d.docId, name: d.name, status: d.status, position: d.position,
      ...(d.pages ? { pages: d.pages } : {}),
      markups: counts.markups.get(d.docId) ?? 0,
      viewers: viewersOf(d.docId),
    }));
    /* Attendees are the people CONNECTED to the control room — one entry per person,
       however many windows they have open. */
    const byIdentity = new Map<string, HuddleStateFrame["attendees"][number]>();
    for (const sub of controlSubs.get(h.id) ?? []) {
      if (byIdentity.has(sub.identity)) continue;
      const looking = lookingOf(sub.identity);
      byIdentity.set(sub.identity, { name: sub.identity, role: sub.role, verified: sub.verified, ...(looking ? { looking } : {}) });
    }
    const p = h.state === "open" ? presenting.get(h.id) : undefined;
    return {
      t: "huddleState", huddleId: h.id, title: h.title, state: h.state, round: h.round, role, mode: h.mode, documents,
      attendees: [...byIdentity.values()],
      /* §63.5 — who hosts it, whether or not they are connected (attendees are the connected). */
      ...(h.host ? { host: h.host } : {}),
      ...(h.purgeAt ? { purgeAt: h.purgeAt } : {}),
      ...(p
        ? {
            presenter: {
              name: p.name,
              ...(p.docId !== undefined ? { docId: p.docId } : {}),
              ...(p.page !== undefined ? { page: p.page } : {}),
              ...(p.viewport !== undefined ? { viewport: p.viewport } : {}),
              followers: p.followers.size,
            },
          }
        : {}),
    };
  }

  /* §63.5's coalescing — see `COUNTS_MIN_INTERVAL_MS`. ⚠ Wall time, not `deps.now`: these
     are real timers, and a test's frozen clock must not stall them. */
  const countTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastPush = new Map<string, number>();
  function scheduleCounts(huddleId: string): void {
    if (closing || countTimers.has(huddleId)) return;
    const wait = Math.max(0, (lastPush.get(huddleId) ?? Number.NEGATIVE_INFINITY) + COUNTS_MIN_INTERVAL_MS - Date.now());
    const timer = setTimeout(() => {
      countTimers.delete(huddleId);
      void notify(huddleId);
    }, wait);
    timer.unref?.();
    countTimers.set(huddleId, timer);
  }

  function forgetCounts(huddleId: string): void {
    for (const room of [...storedMarkups.keys()]) if (isRoomOfHuddle(room, huddleId)) storedMarkups.delete(room);
    lastPush.delete(huddleId);
  }

  /** The page a DOCUMENT-room connection's presence names now, from the room's own roster. */
  const pageOf = (room: string, clientId: string): number | undefined =>
    deps.rooms?.liveCounts?.(room)?.roster.find((m) => m.clientId === clientId)?.presence.page;

  /**
   * ws-host's `onActivity`: markups applied, or somebody moved. ⚠ Called inside the message
   * handler at the cursor's rate — it only records a page change and schedules; the push
   * itself is coalesced. A presence frame that did not change the PAGE (a cursor move)
   * schedules nothing.
   */
  function onActivity(room: string, clientId: string, kind: "op" | "presence", context: unknown): void {
    if (!isHuddleContext(context) || room === `project:${context.huddleId}`) return;
    if (kind === "op") {
      storedMarkups.delete(room);
      scheduleCounts(context.huddleId);
      return;
    }
    const sub = [...(roomSubs.get(room) ?? [])].find((x) => x.clientId === clientId);
    if (!sub) return;
    const page = pageOf(room, clientId);
    if (page === sub.page) return;
    sub.page = page;
    sub.pageAt = Date.now();
    scheduleCounts(context.huddleId);
  }

  /** Set by `shutdown()`: once the server is closing, nothing more is pushed. */
  let closing = false;

  /**
   * Tell everyone in a Huddle's control room its current state — each their own view.
   *
   * ⚠⚠ It NEVER rejects. A live update is a courtesy; the next one corrects a missed one.
   * The first version could reject — measured: during shutdown, closing sockets fired a
   * "someone left" update that read the database AFTER it was closed ("database is not
   * open"), and the rejection was unhandled. Node's default for an unhandled rejection is
   * to CRASH THE PROCESS, so a courtesy message could have taken the whole server down.
   */
  async function notify(huddleId: string): Promise<void> {
    if (closing) return;
    /* A push carries fresh counts, so a coalesced one still waiting is now redundant. */
    const pending = countTimers.get(huddleId);
    if (pending) clearTimeout(pending);
    countTimers.delete(huddleId);
    lastPush.set(huddleId, Date.now());
    try {
      const h = await deps.store.getHuddle(huddleId);
      if (!h || h.state === "purged") return;
      const subs = [...(controlSubs.get(huddleId) ?? [])];
      if (subs.length === 0) return;
      const docs = await deps.store.listHuddleDocuments(huddleId);
      const counts = await countsFor(huddleId, docs);
      for (const sub of subs) {
        if (closing) return;
        /* Each person's role as it is NOW — a promotion or demotion reaches their frame. */
        const role = await currentRole(h, sub.identity, sub.role === "host");
        if (!role) continue;
        sub.send(stateFor(h, docs, counts, role));
      }
    } catch (e) {
      if (!closing) console.error(`[huddles] could not push state for ${huddleId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * What a document room IS, as its `roomState` frame says it. The Huddle's state wins
   * over the document's: a finished Huddle's open document is still read-only.
   */
  function roomStateOf(state: HuddleRecord["state"], status: DocumentStatus): ServerMsg {
    if (state === "finishing" || state === "finished") return { t: "roomState", readOnly: true, reason: state };
    if (status !== "open") return { t: "roomState", readOnly: true, reason: status === "locked" ? "locked" : "removed" };
    return { t: "roomState", readOnly: false };
  }

  /**
   * A document-room joiner is told straight away if the room is read-only — or it would
   * find out one refused markup at a time. Nothing is sent for a writable room. ⚠ Never
   * rejects, on `notify`'s rule.
   */
  async function tellJoiner(huddleId: string, room: string, sub: Sub): Promise<void> {
    try {
      const h = await deps.store.getHuddle(huddleId);
      const r = parseRoomId(room);
      if (closing || !h || h.state === "purged" || r?.scope !== "doc") return;
      const doc = (await deps.store.listHuddleDocuments(huddleId)).find((d) => d.docId === r.docId);
      if (!doc) return;
      const frame = roomStateOf(h.state, doc.status);
      if ((frame as { readOnly: boolean }).readOnly) sub.send(frame);
    } catch (e) {
      if (!closing) console.error(`[huddles] could not tell a joiner its room state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Stop pushing — the server calls this BEFORE it closes the store. */
  function shutdown(): void {
    closing = true;
    for (const t of countTimers.values()) clearTimeout(t);
    countTimers.clear();
    controlSubs.clear();
    roomSubs.clear();
  }

  /**
   * Tell a document room it became read-only, or writable again. ⚠ The EXPLANATION, not
   * the enforcement: `writeGate` is what actually refuses an op. This is so a live client
   * can grey out its tools instead of finding out one refused markup at a time.
   */
  function tellRoom(huddleId: string, docId: string, status: DocumentStatus): void {
    sendRoom(huddleId, docId, roomStateOf("open", status));
  }
  function sendRoom(huddleId: string, docId: string, frame: ServerMsg): void {
    for (const sub of roomSubs.get(huddleDocumentRoom(huddleId, docId)) ?? []) sub.send(frame);
  }
  /** Tell EVERY document room what it now is — after a state change of the whole Huddle. */
  async function tellAllRooms(h: Pick<HuddleRecord, "id" | "state">): Promise<void> {
    for (const d of await deps.store.listHuddleDocuments(h.id)) sendRoom(h.id, d.docId, roomStateOf(h.state, d.status));
  }

  /**
   * ws-host's `onJoin`, for a Huddle room. Registers the connection, sends a control-room
   * joiner its state straight away, and tells everyone else the attendee list changed.
   * Returns the cleanup ws-host calls when the connection closes.
   */
  function onJoin(room: string, peer: { clientId: string; send(msg: ServerMsg): void }, context: unknown): (() => void) | void {
    if (!isHuddleContext(context)) return;
    const sub: Sub = { send: (m) => peer.send(m), identity: context.identity, role: context.role, verified: context.verified, clientId: peer.clientId, room };
    const isControl = room === `project:${context.huddleId}`;
    const table = isControl ? controlSubs : roomSubs;
    const key = isControl ? context.huddleId : room;
    const set = table.get(key) ?? new Set<Sub>();
    set.add(sub);
    table.set(key, set);
    if (isControl) void notify(context.huddleId);
    else {
      void tellJoiner(context.huddleId, room, sub);
      /* §63.5 — the hello's presence already carries the page, if the document is in front. */
      sub.page = pageOf(room, peer.clientId);
      sub.pageAt = Date.now();
      scheduleCounts(context.huddleId);
    }
    return () => {
      set.delete(sub);
      if (set.size === 0) table.delete(key);
      if (!isControl) scheduleCounts(context.huddleId);
      /* §63.14 — someone with no window left in the Huddle is no longer following anyone. */
      if (isControl && ![...(controlSubs.get(context.huddleId) ?? [])].some((x) => x.identity === context.identity)) {
        presenting.get(context.huddleId)?.followers.delete(context.identity);
      }
      /* §63.5 — nobody left to tell: forget this Huddle's remembered counts, so the cache
         holds only Huddles someone is in. ⚠ This, not the purge, is what empties it — a
         Huddle is purged three ways (host, admin, retention sweep) and every one of them
         disconnects everybody first. */
      if (isControl && !controlSubs.has(context.huddleId)) forgetCounts(context.huddleId);
      if (isControl) void notify(context.huddleId);
    };
  }

  /**
   * May this room take markups RIGHT NOW? The ws-host asks on every op batch, so a lock or
   * a finish reaches connections that are already live (§A5, §A6) — the handshake alone
   * decided only who they are, not what the document has since become.
   */
  async function writeGate(room: string, kind: string = "op", context?: unknown): Promise<{ code: ErrorCode; message: string } | null> {
    const huddleId = huddleIdOfRoom(room);
    if (!huddleId) return null;
    if (kind === "chatSend") {
      const h = await deps.store.getHuddle(huddleId);
      if (!h || h.state === "purged") return { code: "huddle_purged", message: "this Huddle no longer exists" };
      if (h.state !== "open") return { code: "huddle_finished", message: "this Huddle is finished — chat is closed" };
      if (isHuddleContext(context)) {
        const role = await currentRole(h, context.identity, context.role === "host");
        if (!role) return { code: "unauthorized", message: "you are no longer in this Huddle" };
      }
      return null;
    }
    const r = parseRoomId(room);
    if (r?.scope !== "doc") return { code: "unauthorized", message: "a Huddle's control room carries no markups" };
    /* ⚠ A Huddle document room is a MARKUP room. Sheet rows, comments and Draft geometry
       have no place in it, and would ride along in its snapshot — and its archive. */
    if (kind !== "op") return { code: "unauthorized", message: "a Huddle room carries markups only" };
    const h = await deps.store.getHuddle(huddleId);
    if (!h || h.state === "purged") return { code: "huddle_purged", message: "this Huddle no longer exists" };
    if (h.state !== "open") return { code: "huddle_finished", message: "this Huddle is finished — it is read-only" };
    const doc = (await deps.store.listHuddleDocuments(huddleId)).find((d) => d.docId === r.docId);
    if (!doc || doc.status !== "open") return { code: "document_locked", message: "this document is locked for markup" };
    /* ⚠⚠ The person's role NOW, not at their handshake — a demotion to View or a removal
       holds from the next op on a connection that is already open. */
    if (isHuddleContext(context)) {
      const role = await currentRole(h, context.identity, context.role === "host");
      if (!role) return { code: "unauthorized", message: "you are no longer in this Huddle" };
      if (role === "view") return { code: "unauthorized", message: "your role in this Huddle is View" };
    }
    return null;
  }

  /**
   * The ticket on an HTTP request (`Authorization: Bearer <ticket>`), checked against the
   * Huddle in the URL — with `role` replaced by the person's role NOW (`currentRole`), so a
   * ticket minted before a demotion or a removal carries none of what was taken away.
   */
  async function bearer(authorization: string | undefined, huddleId: string): Promise<{ ok: true; claims: HuddleTicketClaims } | { ok: false; status: number; reason: string }> {
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const t = checkHuddleTicket(deps.secret, token, now());
    if (!t.ok) return { ok: false, status: 401, reason: t.reason };
    /* ⚠ Same rule as the rooms: a ticket is for ONE Huddle. */
    if (t.claims.huddleId !== huddleId) return { ok: false, status: 403, reason: "this ticket is for a different Huddle" };
    const h = await deps.store.getHuddle(huddleId);
    /* A missing or purged Huddle is each caller's own 410 — it has no role to resolve. */
    if (!h || h.state === "purged") return { ok: true, claims: t.claims };
    const role = await currentRole(h, t.claims.identity, t.claims.role === "host");
    if (!role) return { ok: false, status: 403, reason: "you are no longer in this Huddle" };
    return { ok: true, claims: { ...t.claims, role } };
  }

  /**
   * A person's role in a Huddle RIGHT NOW — `join`'s rule, re-run. ⚠⚠ A ticket lives ten
   * minutes and a connection lives for hours; both were minted with the role at that
   * moment. A host who demotes or removes someone expects it to hold from the next thing
   * they do, not from their next join. So every write (`writeGate`), every HTTP call
   * (`bearer`) and every admission re-resolves, and only the HOST role — proved by the
   * host key, not by a list — is taken from the ticket as final. `null` = not in it.
   */
  async function currentRole(h: HuddleRecord, identity: string, isHost: boolean): Promise<HuddleRole | null> {
    if (isHost) return "host";
    const invite = (await deps.store.listHuddleInvites(h.id)).find((i) => i.email === identity);
    if (invite) return invite.role;
    return h.mode === "open" ? h.openRole : null;
  }

  /**
   * Add a document (§A6). The server route has ALREADY streamed the body, enforced the
   * size cap and hashed it; this decides whether the caller may, and records it.
   * ⚠ Replacing a document is not in 0.7.3: a new version is a NEW document, and the old
   * one is set to `removed`. So a second PUT to an existing id is refused, never merged.
   */
  async function putDocument(a: { huddleId: string; docId: string; name: string; bytes: Uint8Array; sha256: string; authorization?: string; pages?: string | null }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    if (!mayTake(auth.claims.role, "addDocument")) return { status: 403, body: { reason: "your role cannot add documents" } };
    if (!HuddleDocIdSchema.safeParse(a.docId).success) return { status: 400, body: { reason: "not a document id" } };
    const h = await deps.store.getHuddle(a.huddleId);
    if (!h || h.state === "purged") return { status: 410, body: { reason: "purged" } };
    if (h.state !== "open") return { status: 409, body: { reason: "this Huddle is finished — documents cannot be added" } };
    /* ⚠ The magic, so a mis-picked file is refused here rather than failing on every attendee's screen. */
    if (!(a.bytes.length >= 5 && Buffer.from(a.bytes.subarray(0, 5)).toString("latin1") === "%PDF-")) {
      return { status: 415, body: { reason: "that is not a PDF" } };
    }
    const name = a.name.trim().slice(0, 200) || `${a.docId}.pdf`;
    /* §63.5 — the uploader's page count, a CLAIM kept for display (never parsed from the PDF
       here: see `HuddleDocumentSummarySchema.pages`). A malformed one is refused, not dropped,
       so a client that sends it wrong finds out. */
    let pages: number | undefined;
    if (a.pages !== undefined && a.pages !== null && a.pages !== "") {
      pages = /^[1-9][0-9]{0,5}$/.test(a.pages) ? Number(a.pages) : NaN;
      if (!(pages! >= 1 && pages! <= 100_000)) return { status: 400, body: { reason: "pages is a whole number from 1 to 100000" } };
    }
    const t = now();
    /* ⚠⚠ ONE store call: blob and row together, with the state and the duplicate id
       re-checked in the same transaction. The checks above are for a fast, specific
       answer; this is the one that holds (see `addHuddleDocument`). Content-addressed:
       two Huddles over one drawing store it once. */
    const added = await deps.store.addHuddleDocument({
      huddleId: a.huddleId, docId: a.docId, name, pdfHash: a.sha256, bytes: a.bytes.length, status: "open",
      ...(pages !== undefined ? { pages } : {}),
      addedBy: auth.claims.identity, addedAt: t,
    }, a.bytes);
    if (!added.ok) {
      if (added.reason === "exists") return { status: 409, body: { reason: "a document with that id already exists — add the new version as a new document" } };
      if (added.reason === "gone") return { status: 410, body: { reason: "purged" } };
      return { status: 409, body: { reason: "this Huddle is finished — documents cannot be added" } };
    }
    await deps.store.appendHuddleEvent({ huddleId: a.huddleId, at: t, who: auth.claims.identity, what: "add-document", detail: a.docId });
    await notify(a.huddleId);
    return { status: 201, body: { docId: a.docId, name, pdfHash: a.sha256, bytes: a.bytes.length, ...(pages !== undefined ? { pages } : {}) } };
  }

  /** Fetch a document's PDF. `ETag` is its hash, so Redline skips a download it already has. */
  async function getDocument(a: { huddleId: string; docId: string; authorization?: string; ifNoneMatch?: string }): Promise<{ status: number; body: unknown; pdf?: Uint8Array; etag?: string }> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const h = await deps.store.getHuddle(a.huddleId);
    if (!h || h.state === "purged") return { status: 410, body: { reason: "purged" } };
    const doc = (await deps.store.listHuddleDocuments(a.huddleId)).find((d) => d.docId === a.docId);
    /* ⚠ A removed document is invisible below Manage — the same answer as one that never existed. */
    if (!doc || (doc.status === "removed" && !mayTake(auth.claims.role, "setDocumentStatus"))) return { status: 404, body: { reason: "no such document" } };
    const etag = `"${doc.pdfHash}"`;
    if (a.ifNoneMatch === etag) return { status: 304, body: null, etag };
    const pdf = await deps.store.getBlob(`pdf/${doc.pdfHash}`);
    if (!pdf) return { status: 500, body: { reason: "the document's file is missing on the server" } };
    return { status: 200, body: null, pdf, etag };
  }

  /** Change a document's status, name or position (§A6) — Manage and the host. */
  async function updateDocument(a: { huddleId: string; docId: string; authorization?: string; patch: unknown }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    if (!mayTake(auth.claims.role, "setDocumentStatus")) return { status: 403, body: { reason: "your role cannot change documents" } };
    const patch = (a.patch ?? {}) as { status?: unknown; name?: unknown; position?: unknown };
    const status = patch.status === undefined ? undefined : DocumentStatusSchema.safeParse(patch.status);
    if (status && !status.success) return { status: 400, body: { reason: "not a document status" } };
    if (patch.name !== undefined && (typeof patch.name !== "string" || !patch.name.trim())) return { status: 400, body: { reason: "a name must be text" } };
    if (patch.position !== undefined && !(Number.isInteger(patch.position) && (patch.position as number) >= 0)) return { status: 400, body: { reason: "a position is a whole number" } };
    /* ⚠ ONE store call that re-checks the Huddle is open and the document exists inside
       the write (see `patchHuddleDocument`) — never read-then-upsert. */
    const patched = await deps.store.patchHuddleDocument(a.huddleId, a.docId, {
      ...(status?.success ? { status: status.data } : {}),
      ...(typeof patch.name === "string" ? { name: patch.name.trim().slice(0, 200) } : {}),
      ...(typeof patch.position === "number" ? { position: patch.position } : {}),
    });
    if (!patched.ok) {
      if (patched.reason === "gone") return { status: 410, body: { reason: "purged" } };
      if (patched.reason === "not-open") return { status: 409, body: { reason: "this Huddle is finished" } };
      return { status: 404, body: { reason: "no such document" } };
    }
    const { before: doc, doc: next } = patched;
    if (next.status !== doc.status) tellRoom(a.huddleId, a.docId, next.status);
    await notify(a.huddleId);
    await deps.store.appendHuddleEvent({ huddleId: a.huddleId, at: now(), who: auth.claims.identity, what: "update-document", detail: JSON.stringify({ docId: a.docId, ...(status?.success ? { status: status.data } : {}) }) });
    return { status: 200, body: { docId: next.docId, name: next.name, status: next.status, position: next.position } };
  }

  /* ── the state machine: finish, cancel, complete, reopen, delete (§A5) ──────── */

  /**
   * Huddles whose finish has STARTED in this process. Set synchronously, before the first
   * `await` of the freeze, and read by `writeGateNow` — the synchronous gate ws-host asks
   * immediately before applying an op. ⚠⚠ This is what makes "an op in flight across
   * finish" safe: the async gate reads the store and an op can pass it a few microtasks
   * before it applies; this flag is checked with nothing in between. After a restart the
   * STORED state (finishing) refuses ops through the async gate instead.
   */
  const freezing = new Set<string>();

  function writeGateNow(room: string, _kind: string): { code: ErrorCode; message: string } | null {
    const huddleId = huddleIdOfRoom(room);
    if (huddleId && freezing.has(huddleId)) return { code: "huddle_finished", message: "this Huddle is being finished — it is read-only" };
    return null;
  }

  /** The caller, if they hold a ticket for THIS Huddle whose role may take `action`. */
  async function asRole(authorization: string | undefined, huddleId: string, action: Parameters<typeof mayTake>[1]): Promise<{ ok: true; claims: HuddleTicketClaims; h: HuddleRecord } | { ok: false; reply: Reply }> {
    const auth = await bearer(authorization, huddleId);
    if (!auth.ok) return { ok: false, reply: { status: auth.status, body: { reason: auth.reason } } };
    if (!mayTake(auth.claims.role, action)) return { ok: false, reply: { status: 403, body: { reason: "your role in this Huddle cannot do that" } } };
    const h = await deps.store.getHuddle(huddleId);
    if (!h || h.state === "purged") return { ok: false, reply: { status: 410, body: { reason: "purged" } } };
    return { ok: true, claims: auth.claims, h };
  }

  const wrongState = (h: HuddleRecord, want: string): Reply => ({ status: 409, body: { reason: `this Huddle is ${h.state}; that needs it ${want}`, state: h.state } });

  async function currentRound(h: HuddleRecord) {
    return (await deps.store.listHuddleRounds(h.id)).find((r) => r.round === h.round) ?? { huddleId: h.id, round: h.round, openedAt: h.createdAt };
  }

  /**
   * OPEN → FINISHING (§A5): freeze every document at its current clock and archive it.
   *
   * ⚠⚠ The order is the whole design:
   *  1. `freezing` is set — from here no op applies (`writeGateNow`), synchronously.
   *  2. the state is written FINISHING — from here no document can be added or changed,
   *     and a restart still refuses ops.
   *  3. THEN the documents are listed and each snapshot is archived. Listing after step 2
   *     means a document uploaded just before the freeze is in the archive, not orphaned.
   * An op either applied before step 1, and so is in the snapshot, or is refused. Never
   * both, never neither.
   */
  async function finish(a: { huddleId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (g.h.state !== "open") return wrongState(g.h, "open");
    if (freezing.has(g.h.id)) return { status: 409, body: { reason: "this Huddle is already being finished" } };
    freezing.add(g.h.id);
    let h: HuddleRecord;
    try {
      const fresh = await deps.store.getHuddle(g.h.id);
      if (!fresh || fresh.state !== "open") {
        freezing.delete(g.h.id);
        return fresh ? wrongState(fresh, "open") : { status: 410, body: { reason: "purged" } };
      }
      const t = now();
      h = { ...fresh, state: "finishing", updatedAt: t };
      await deps.store.updateHuddle(h);
    } catch (e) {
      freezing.delete(g.h.id);
      throw e;
    }
    const t = now();
    const clocks: Record<string, number> = {};
    for (const d of await deps.store.listHuddleDocuments(h.id)) {
      const room = huddleDocumentRoom(h.id, d.docId);
      const snap = deps.rooms?.liveSnapshot(room) ?? (await deps.store.loadSnapshot(room)) ?? { room, markups: {}, layers: {}, pages: {}, clock: 0 };
      /* ⚠ Written once and never again for this round — reopen starts round n+1 in the
         same rooms, and this file is what keeps round n downloadable exactly as it was. */
      await deps.store.putBlob(roundSnapshotKey(h.id, h.round, d.docId), Buffer.from(JSON.stringify(snap)));
      clocks[d.docId] = snap.clock;
    }
    /* The clocks are written LAST: their presence is what says the freeze completed, and
       `complete` refuses a round without them. */
    await deps.store.putHuddleRound({ ...(await currentRound(h)), finishedAt: t, finishedBy: g.claims.identity, clocks });
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: g.claims.identity, what: "finish", detail: String(h.round) });
    await tellAllRooms(h);
    await notify(h.id);
    return { status: 200, body: { state: "finishing", round: h.round, clocks } };
  }

  /** FINISHING → OPEN: the host changed their mind, or their render failed. Same round. */
  async function cancel(a: { huddleId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (g.h.state !== "finishing") return wrongState(g.h, "finishing");
    const t = now();
    const h: HuddleRecord = { ...g.h, state: "open", updatedAt: t };
    await deps.store.updateHuddle(h);
    const cur = await currentRound(h);
    await deps.store.putHuddleRound({ huddleId: cur.huddleId, round: cur.round, openedAt: cur.openedAt });
    freezing.delete(h.id);
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: g.claims.identity, what: "cancel-finish", detail: String(h.round) });
    await tellAllRooms(h);
    await notify(h.id);
    return { status: 200, body: { state: "open", round: h.round } };
  }

  /**
   * Store one of a round's artifacts (§A7) — a rendered PDF or the report. Host only,
   * FINISHING only, CURRENT round only. The route has already capped and hashed the body.
   */
  async function putArtifact(a: { huddleId: string; round: number; name: string; bytes: Uint8Array; sha256: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (!HuddleArtifactNameSchema.safeParse(a.name).success) return { status: 400, body: { reason: "not an artifact name" } };
    if (g.h.state !== "finishing") return wrongState(g.h, "finishing");
    if (a.round !== g.h.round) return { status: 409, body: { reason: `artifacts are for the current round (${g.h.round})` } };
    await deps.store.putBlob(roundArtifactKey(g.h.id, a.round, a.name), a.bytes);
    return { status: 201, body: { name: a.name, sha256: a.sha256, bytes: a.bytes.length } };
  }

  /**
   * FINISHING → FINISHED, on the host's manifest (§A7). ⚠⚠ Every entry is checked against
   * the bytes the server HOLDS for that name — a manifest naming a file never uploaded, or
   * uploaded different, leaves the Huddle FINISHING. The retention clock starts here.
   */
  async function complete(a: { huddleId: string; authorization?: string; manifest: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (g.h.state !== "finishing") return wrongState(g.h, "finishing");
    const m = HuddleArtifactManifestSchema.safeParse(a.manifest);
    if (!m.success) return { status: 400, body: { reason: "not a manifest", issues: m.error.issues.map((i) => i.message) } };
    const cur = await currentRound(g.h);
    if (!cur.clocks) return { status: 409, body: { reason: "the freeze did not complete — cancel and finish again" } };
    for (const e of m.data.artifacts) {
      const held = await deps.store.getBlob(roundArtifactKey(g.h.id, g.h.round, e.name));
      if (!held) return { status: 409, body: { reason: `the server never received "${e.name}"`, missing: e.name } };
      if (createHash("sha256").update(held).digest("hex") !== e.sha256 || held.length !== e.bytes) {
        return { status: 409, body: { reason: `"${e.name}" is not the file the manifest describes`, mismatch: e.name } };
      }
    }
    const t = now();
    const { purgeAt: _drop, ...rest } = g.h;
    const h: HuddleRecord = { ...rest, state: "finished", updatedAt: t, ...(g.h.retentionDays === null ? {} : { purgeAt: t + g.h.retentionDays * DAY_MS }) };
    await deps.store.updateHuddle(h);
    await deps.store.putHuddleRound({ ...cur, artifacts: m.data });
    freezing.delete(h.id);
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: g.claims.identity, what: "complete", detail: String(h.round) });
    await tellAllRooms(h);
    await notify(h.id);
    try {
      await deps.onFinished?.(h.id, h.round);
    } catch (e) {
      console.error(`[huddles] a finished-round hook failed for ${h.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { status: 200, body: { state: "finished", round: h.round, ...(h.purgeAt ? { purgeAt: h.purgeAt } : {}) } };
  }

  /** FINISHED → OPEN as round n+1 (§A5). The retention clock stops; round n stays archived. */
  async function reopen(a: { huddleId: string; authorization?: string; body?: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "reopen");
    if (!g.ok) return g.reply;
    if (g.h.state !== "finished") return wrongState(g.h, "finished");
    const req = ReopenHuddleRequestSchema.safeParse(a.body ?? {});
    if (!req.success) return { status: 400, body: { reason: "reopen takes { code?, send? }" } };
    if (req.data.send && (req.data.code === undefined || !(await secretMatches(normaliseCode(req.data.code), g.h.codeHash)))) {
      return { status: 400, body: { reason: "telling the invitees needs this Huddle's join code" } };
    }
    const t = now();
    const { purgeAt: _drop, ...rest } = g.h;
    const h: HuddleRecord = { ...rest, state: "open", round: g.h.round + 1, updatedAt: t };
    await deps.store.putHuddleRound({ huddleId: h.id, round: h.round, openedAt: t });
    await deps.store.updateHuddle(h);
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: g.claims.identity, what: "reopen", detail: String(h.round) });
    await tellAllRooms(h);
    await notify(h.id);
    if (!req.data.send) return { status: 200, body: { state: "open", round: h.round } };
    const mail: MailOutcome[] = [];
    for (const i of await deps.store.listHuddleInvites(h.id)) {
      mail.push(await mailOne(h, i.email, "reopened", buildReopened({ title: h.title, round: h.round, code: req.data.code!, publicUrl: deps.publicUrl ?? null })));
    }
    return { status: 200, body: { state: "open", round: h.round, mail } };
  }

  /**
   * The host deletes the Huddle, in any state (§A5) — the SAME purge as retention, so a
   * late link answers `410 purged` and a live connection is dropped with `huddle_purged`.
   * ⚠ `purgeHuddle`, never `deleteHuddle`: the tombstone is what tells a late visitor why.
   */
  async function remove(a: { huddleId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "delete");
    if (!g.ok) return g.reply;
    const released = await deps.store.purgeHuddle(g.h.id, { at: now(), by: g.claims.identity });
    if (released === null) return { status: 410, body: { reason: "purged" } };
    freezing.delete(g.h.id);
    deps.rooms?.discardWhere((room) => isRoomOfHuddle(room, g.h.id), "this Huddle was deleted by its host", "huddle_purged");
    return { status: 200, body: { purged: true } };
  }

  /** How long a FINISHED Huddle is kept (§A8). On a finished one, the date moves now. */
  async function setRetention(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "setRetention");
    if (!g.ok) return g.reply;
    const days = RetentionDaysSchema.safeParse((a.body as { days?: unknown } | null)?.days);
    if (!days.success) return { status: 400, body: { reason: "days must be a whole number of days, or null to keep it until deleted" } };
    const { purgeAt: _drop, ...rest } = g.h;
    let purgeAt: number | undefined;
    if (g.h.state === "finished" && days.data !== null) {
      const finishedAt = (await currentRound(g.h)).finishedAt ?? g.h.updatedAt;
      purgeAt = finishedAt + days.data * DAY_MS;
    }
    const t = now();
    await deps.store.updateHuddle({ ...rest, retentionDays: days.data, updatedAt: t, ...(purgeAt === undefined ? {} : { purgeAt }) });
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: t, who: g.claims.identity, what: "set-retention", detail: String(days.data) });
    await notify(g.h.id);
    return { status: 200, body: { retentionDays: days.data, ...(purgeAt === undefined ? {} : { purgeAt }) } };
  }

  /**
   * A round's frozen snapshot of one document (§A7: "final snapshot per document"). Any
   * attendee; a removed document only for Manage and the host, as everywhere. ⚠ The
   * CURRENT round has no final snapshot while it is open.
   */
  async function getFinal(a: { huddleId: string; docId: string; round: number; authorization?: string }): Promise<{ status: number; body: unknown; json?: Uint8Array }> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const h = await deps.store.getHuddle(a.huddleId);
    if (!h || h.state === "purged") return { status: 410, body: { reason: "purged" } };
    if (!Number.isInteger(a.round) || a.round < 1 || a.round > h.round) return { status: 404, body: { reason: "no such round" } };
    if (a.round === h.round && h.state === "open") return { status: 409, body: { reason: "this round is not finished" } };
    const doc: HuddleDocumentRecord | undefined = (await deps.store.listHuddleDocuments(a.huddleId)).find((d) => d.docId === a.docId);
    if (!doc || (doc.status === "removed" && !mayTake(auth.claims.role, "setDocumentStatus"))) return { status: 404, body: { reason: "no such document" } };
    const json = await deps.store.getBlob(roundSnapshotKey(h.id, a.round, a.docId));
    if (!json) return { status: 404, body: { reason: "this document was not in that round" } };
    return { status: 200, body: null, json };
  }

  /* ── the invite list and the mode (§A3.1, §A4) ──────────────────────────── */

  /**
   * Disconnect every live connection of this Huddle whose person has NO role any more —
   * removed from the list in invite mode, or not on it when the mode became invite.
   * Returns the identities disconnected. ⚠ The host is never among them (`currentRole`).
   */
  async function dropThoseWithoutRole(h: HuddleRecord): Promise<string[]> {
    const dropped = new Set<string>();
    const subs = [...[...controlSubs.values()].flatMap((s) => [...s]), ...[...roomSubs.values()].flatMap((s) => [...s])]
      .filter((s) => s.room === `project:${h.id}` || s.room.startsWith(`doc:${h.id}/`));
    for (const sub of subs) {
      if (await currentRole(h, sub.identity, sub.role === "host")) continue;
      deps.rooms?.kick(sub.room, sub.clientId);
      dropped.add(sub.identity);
    }
    return [...dropped].sort();
  }

  /** Who is connected now and would have no role under `h` — for the mode switch's warning. */
  async function wouldLoseRole(h: HuddleRecord): Promise<string[]> {
    const who = new Set<string>();
    for (const sub of controlSubs.get(h.id) ?? []) if (!(await currentRole(h, sub.identity, sub.role === "host"))) who.add(sub.identity);
    for (const [room, set] of roomSubs) {
      if (!room.startsWith(`doc:${h.id}/`)) continue;
      for (const sub of set) if (!(await currentRole(h, sub.identity, sub.role === "host"))) who.add(sub.identity);
    }
    return [...who].sort();
  }

  /** The invite list — Manage and the host. Addresses, roles, and whether each was proved. */
  async function listInvites(a: { huddleId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "invite");
    if (!g.ok) return g.reply;
    const invites = (await deps.store.listHuddleInvites(g.h.id))
      .map((i) => ({ email: i.email, role: i.role, invitedAt: i.invitedAt, verified: i.verifiedAt !== undefined }))
      .sort((x, y) => x.email.localeCompare(y.email));
    /* `requireVerification` rides along so the host's switch shows what IS set, not what
       this computer last asked for — a second host device would otherwise guess. */
    return { status: 200, body: { mode: g.h.mode, openRole: g.h.openRole, requireVerification: g.h.requireVerification === true, invites } };
  }

  /**
   * Invite someone, or change their role (§A4). Manage may invite and change roles BELOW
   * Manage; ⚠ granting Manage — or changing or removing a Manage invitee — is the host's
   * alone (`grantManage`), or a Manage attendee could promote a friend to their own level.
   * The change holds from the invitee's next op on any connection they already have.
   */
  async function putInvite(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "invite");
    if (!g.ok) return g.reply;
    const req = HuddleInviteRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "an invite is an email address and a role" } };
    const email = normaliseIdentity(req.data.email);
    if (!isMailbox(email)) return { status: 400, body: { reason: "not a single email address" } };
    /* ⚠ Checked against the stored hash BEFORE anything changes: a wrong code must not put
       a real address in an invite mail — or on the list — with a code that opens nothing. */
    if (req.data.code !== undefined && !(await secretMatches(normaliseCode(req.data.code), g.h.codeHash))) {
      return { status: 400, body: { reason: "that is not this Huddle's join code" } };
    }
    const existing = (await deps.store.listHuddleInvites(g.h.id)).find((i) => i.email === email);
    if ((req.data.role === "manage" || existing?.role === "manage") && !mayTake(g.claims.role, "grantManage")) {
      return { status: 403, body: { reason: "only the host can grant or change Manage" } };
    }
    const t = now();
    await deps.store.putHuddleInvite({
      huddleId: g.h.id, email, role: req.data.role, invitedAt: existing?.invitedAt ?? t,
      ...(existing?.verifiedAt !== undefined ? { verifiedAt: existing.verifiedAt } : {}),
    });
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: t, who: g.claims.identity, what: existing ? "change-role" : "invite", detail: JSON.stringify({ email, role: req.data.role }) });
    await notify(g.h.id);
    const mail: MailOutcome = req.data.code === undefined
      ? { to: email, sent: false, reason: "no join code was supplied, so no invite mail was written" }
      : await mailOne(g.h, email, "invite", buildInvite({
        title: g.h.title, hostName: g.h.host, code: req.data.code, role: req.data.role,
        hasPassword: g.h.passwordHash !== undefined, publicUrl: deps.publicUrl ?? null,
      }));
    return { status: existing ? 200 : 201, body: { email, role: req.data.role, mail } };
  }

  /** Take someone off the list. In invite mode they are disconnected at once (§A3.1). */
  async function removeInvite(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "invite");
    if (!g.ok) return g.reply;
    const raw = (a.body as { email?: unknown } | null)?.email;
    const email = typeof raw === "string" ? normaliseIdentity(raw) : "";
    const existing = (await deps.store.listHuddleInvites(g.h.id)).find((i) => i.email === email);
    if (!existing) return { status: 404, body: { reason: "that address is not on the list" } };
    if (existing.role === "manage" && !mayTake(g.claims.role, "grantManage")) return { status: 403, body: { reason: "only the host can remove a Manage attendee" } };
    await deps.store.removeHuddleInvite(g.h.id, email);
    /* ⚠ Their proof goes with them: a device token must not let a removed address back in
       as "verified" if it is ever invited again by someone else's typing. */
    await deps.store.revokeDeviceTokens(g.h.id, email, now());
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: now(), who: g.claims.identity, what: "uninvite", detail: email });
    const disconnected = await dropThoseWithoutRole(g.h);
    await notify(g.h.id);
    return { status: 200, body: { removed: email, disconnected } };
  }

  /**
   * Switch the mode or the open-mode default role (§A3.1). Invite → Open admits people not
   * on the list; ⚠ Open → Invite disconnects everyone connected who is not on it, so it
   * needs `confirm: true` — without it the answer is 409 naming who would be dropped.
   */
  async function setMode(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "setMode");
    if (!g.ok) return g.reply;
    const req = HuddleModeRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "mode is invite or open; openRole is view or markup" } };
    const next: HuddleRecord = { ...g.h, mode: req.data.mode, openRole: req.data.openRole ?? g.h.openRole, updatedAt: now() };
    const losing = await wouldLoseRole(next);
    if (losing.length && !req.data.confirm) {
      return { status: 409, body: { reason: "this would disconnect people who are not on the invite list", wouldDisconnect: losing } };
    }
    await deps.store.updateHuddle(next);
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: next.updatedAt, who: g.claims.identity, what: "set-mode", detail: JSON.stringify({ mode: next.mode, openRole: next.openRole }) });
    const disconnected = await dropThoseWithoutRole(next);
    await notify(g.h.id);
    return { status: 200, body: { mode: next.mode, openRole: next.openRole, disconnected } };
  }

  /* ── §63.14 presenter mode ──────────────────────────────────────────────────── */

  /** Choose the presenter, or clear it — Manage and the host. Only someone in the Huddle NOW. */
  async function setPresenter(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "setPresenter");
    if (!g.ok) return g.reply;
    const req = SetPresenterRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "a presenter is a person's name, or null to stop" } };
    if (g.h.state !== "open") return { status: 409, body: { reason: "only an open Huddle has a presenter" } };
    const who = req.data.identity;
    if (who === null) presenting.delete(g.h.id);
    else {
      const here = [...(controlSubs.get(g.h.id) ?? [])].some((x) => x.identity === who);
      if (!here) return { status: 400, body: { reason: "that person is not in the Huddle right now" } };
      /* ⚠ A new presenter starts with nobody following: following Ann is not following Bo. */
      presenting.set(g.h.id, { name: who, followers: new Set() });
    }
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: now(), who: g.claims.identity, what: "set-presenter", detail: who ?? "" });
    await notify(g.h.id);
    return { status: 200, body: { presenter: who } };
  }

  /** Where the presenter is — posted by the presenter ONLY. ⚠ Nobody else can move the view everyone follows. */
  async function presenterAt(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const p = presenting.get(a.huddleId);
    if (!p || p.name !== auth.claims.identity) return { status: 403, body: { reason: "you are not presenting" } };
    const req = PresenterAtRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "a position is a document id and a page" } };
    const doc = (await deps.store.listHuddleDocuments(a.huddleId)).find((d) => d.docId === req.data.docId && d.status !== "removed");
    if (!doc) return { status: 404, body: { reason: "no such document" } };
    const pageChanged = p.docId !== req.data.docId || p.page !== req.data.page;
    const nextViewport = req.data.viewport !== undefined ? req.data.viewport : pageChanged ? undefined : p.viewport;
    if (!pageChanged && sameViewport(p.viewport, nextViewport)) {
      return { status: 200, body: { docId: p.docId, page: p.page, ...(p.viewport ? { viewport: p.viewport } : {}) } };
    }
    p.docId = req.data.docId;
    p.page = req.data.page;
    if (nextViewport !== undefined) p.viewport = nextViewport;
    else delete p.viewport;
    await notify(a.huddleId);
    return { status: 200, body: { docId: p.docId, page: p.page, ...(p.viewport ? { viewport: p.viewport } : {}) } };
  }

  /** Follow the presenter, or stop — each person's own switch. The server only COUNTS it. */
  async function follow(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const req = FollowRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "following is true or false" } };
    const p = presenting.get(a.huddleId);
    if (!p) return { status: 409, body: { reason: "nobody is presenting" } };
    if (p.name === auth.claims.identity) return { status: 400, body: { reason: "the presenter cannot follow themselves" } };
    if (req.data.following) p.followers.add(auth.claims.identity);
    else p.followers.delete(auth.claims.identity);
    await notify(a.huddleId);
    return { status: 200, body: { followers: p.followers.size } };
  }

  /* ── download links for a finished round (§A9.2) ──────────────────────────── */

  /**
   * Mint download links: ONE per (recipient, artifact), so revoking one person's access
   * never revokes anyone else's. The tokens are in this response and nowhere else, ever
   * — only their hashes are stored. Host only, FINISHED rounds only, and only artifacts
   * the round's verified manifest names.
   *
   * ⚠ No expiry date on the link itself: a link lives exactly as long as its Huddle. The
   * purge deletes it (and the file it points at), and a reopen — which clears `purgeAt` —
   * must not strand links a finished round already handed out.
   */
  async function mintLinks(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (!deps.links) return { status: 501, body: { reason: "this server keeps no published links" } };
    const req = MintHuddleLinksRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "not a link request", issues: req.error.issues.map((i) => i.message) } };
    const round = req.data.round ?? g.h.round;
    if (round > g.h.round) return { status: 404, body: { reason: "no such round" } };
    if (round === g.h.round && g.h.state !== "finished") return wrongState(g.h, "finished");
    const rec = (await deps.store.listHuddleRounds(g.h.id)).find((r) => r.round === round);
    const manifest = HuddleArtifactManifestSchema.safeParse(rec?.artifacts);
    if (!manifest.success) return { status: 409, body: { reason: "that round has no completed manifest" } };
    const inManifest = new Set(manifest.data.artifacts.map((x) => x.name));
    const names = req.data.artifacts ?? [...inManifest];
    const stray = names.find((n) => !inManifest.has(n));
    if (stray !== undefined) return { status: 400, body: { reason: `"${stray}" is not an artifact of round ${round}` } };
    if (names.length * req.data.recipients.length > 5000) return { status: 400, body: { reason: "too many links in one request" } };

    const t = now();
    const out: { id: string; recipient: string; artifact: string; path: string; url?: string }[] = [];
    for (const recipient of req.data.recipients) {
      for (const name of names) {
        const token = random(24).toString("base64url");
        const link = PublishedLinkSchema.parse({
          id: `hl-${random(9).toString("hex")}`,
          workspaceId: deps.links.workspaceId,
          tokenHash: linkHash(token),
          capability: "downloadArtifact",
          targetId: huddleLinkTarget(g.h.id, round, name),
          recipient,
          createdAt: t,
          createdBy: g.claims.identity,
        });
        await deps.links.store.saveLink(link);
        const path = `/d/${token}`;
        out.push({ id: link.id, recipient, artifact: name, path, ...(deps.publicUrl ? { url: `${deps.publicUrl}${path}` } : {}) });
      }
    }
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: t, who: g.claims.identity, what: "mint-links", detail: JSON.stringify({ round, count: out.length }) });
    /* §A9.2's finished mail: each recipient gets THEIR OWN links, never anyone else's. */
    const mail: MailOutcome[] = [];
    if (req.data.send) {
      const kindOf = new Map(manifest.data.artifacts.map((x) => [x.name, x.kind] as const));
      for (const recipient of req.data.recipients) {
        const downloads = out.filter((l) => l.recipient === recipient).map((l) => ({ name: l.artifact, kind: kindOf.get(l.artifact)!, path: l.path }));
        mail.push(await mailOne(g.h, recipient, "finished", buildFinished({
          title: g.h.title, round, downloads, purgeAt: g.h.purgeAt ?? null, publicUrl: deps.publicUrl ?? null,
        })));
      }
    }
    return { status: 201, body: { round, links: out, ...(req.data.send ? { mail } : {}) } };
  }

  /** This Huddle's links, as the host's list shows them — never a token, never a hash. */
  async function listLinks(a: { huddleId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    if (!deps.links) return { status: 200, body: { links: [] } };
    const prefix = huddleLinkPrefix(g.h.id);
    const links = (await deps.links.store.listLinks(deps.links.workspaceId))
      .filter((l) => l.capability === "downloadArtifact" && l.targetId.startsWith(prefix))
      .map((l) => {
        const t = parseHuddleLinkTarget(l.targetId);
        return { id: l.id, recipient: l.recipient ?? null, round: t?.round ?? null, artifact: t?.name ?? null, accessCount: l.accessCount, createdAt: l.createdAt, revokedAt: l.revokedAt ?? null };
      });
    return { status: 200, body: { links } };
  }

  /** Revoke ONE link. ⚠ Only a link of THIS Huddle — a host cannot reach another's by id. */
  async function revokeLink(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.huddleId, "finish");
    if (!g.ok) return g.reply;
    const id = (a.body as { id?: unknown } | null)?.id;
    if (typeof id !== "string" || !deps.links) return { status: 404, body: { reason: "no such link" } };
    const prefix = huddleLinkPrefix(g.h.id);
    const link = (await deps.links.store.listLinks(deps.links.workspaceId)).find((l) => l.id === id);
    if (!link || link.capability !== "downloadArtifact" || !link.targetId.startsWith(prefix)) return { status: 404, body: { reason: "no such link" } };
    await deps.links.store.revokeLink(id, now());
    await deps.store.appendHuddleEvent({ huddleId: g.h.id, at: now(), who: g.claims.identity, what: "revoke-link", detail: id });
    return { status: 200, body: { ok: true } };
  }

  /**
   * What `/d/<token>` serves. ⚠ Every failure after the verdict — a purged Huddle, a
   * missing file, a malformed target — is the SAME `unknown` a never-minted token gets:
   * "this link is no longer available" is all a holder can act on, and anything more
   * says the link was real.
   */
  async function resolveDownload(token: string): Promise<{ ok: true; name: string; bytes: Uint8Array } | { ok: false; reason: LinkRefusal }> {
    if (!deps.links || !token) return { ok: false, reason: "unknown" };
    const t0 = now();
    const link = await deps.links.store.findByTokenHash(linkHash(token));
    const v = linkVerdict(link, { capability: "downloadArtifact" }, t0);
    if (!v.ok) return v;
    const target = parseHuddleLinkTarget(v.link.targetId);
    if (!target) return { ok: false, reason: "unknown" };
    const h = await deps.store.getHuddle(target.huddleId);
    if (!h || h.state === "purged") return { ok: false, reason: "unknown" };
    const bytes = await deps.store.getBlob(roundArtifactKey(target.huddleId, target.round, target.name));
    if (!bytes) return { ok: false, reason: "unknown" };
    await deps.links.store.recordAccess(v.link.id, t0);
    return { ok: true, name: target.name, bytes };
  }

  /**
   * Admin: every Huddle on this server — enough to find one, never a secret or a hash.
   * ⚠ Tombstones are listed too (state `purged`), so "where did it go" has an answer.
   */
  async function adminList(): Promise<Reply> {
    const huddles = (await deps.store.listHuddles()).map((h) => ({
      huddleId: h.id, title: h.title, host: h.host, state: h.state, round: h.round, mode: h.mode,
      /* `retentionDays` so the admin page can say what an OPEN Huddle's delete date will be
         ("N days after it finishes", or kept until deleted) — `purgeAt` exists only once
         it has finished. On a tombstone `purgeAt` is WHEN it was deleted. */
      retentionDays: h.retentionDays,
      createdAt: h.createdAt, ...(h.purgeAt !== undefined ? { purgeAt: h.purgeAt } : {}),
    }));
    return { status: 200, body: { huddles } };
  }

  /**
   * Admin: a NEW host key for a Huddle whose host lost theirs (§A3.4) — "recoverable only
   * by the server admin". Returned ONCE; only its hash is stored. ⚠ The old key stops
   * making anyone the host at once; a host ticket already minted from it lives out its
   * ten minutes, as every ticket does.
   */
  async function adminRekey(huddleId: string): Promise<Reply> {
    const h = await deps.store.getHuddle(huddleId);
    if (!h) return { status: 404, body: { reason: "no such Huddle" } };
    if (h.state === "purged") return { status: 410, body: { reason: "purged" } };
    const hostKey = random(32).toString("base64url");
    const t = now();
    await deps.store.updateHuddle({ ...h, hostKeyHash: await hashSecret(hostKey), updatedAt: t });
    await deps.store.appendHuddleEvent({ huddleId: h.id, at: t, who: "admin", what: "rekey" });
    return { status: 200, body: { huddleId: h.id, hostKey } };
  }

  /**
   * Admin: delete a Huddle for everyone — the host's `remove`, without the host key. For
   * the Huddle whose host has gone and whose retention says "keep until I delete it",
   * which nothing else would ever end. ⚠ The SAME `purgeHuddle` as the host's delete and
   * the sweeper's: a tombstone stays (a late link answers `410 purged`), live connections
   * are dropped with `huddle_purged`, and the one surviving event says the admin did it.
   */
  async function adminRemove(huddleId: string): Promise<Reply> {
    const h = await deps.store.getHuddle(huddleId);
    if (!h) return { status: 404, body: { reason: "no such Huddle" } };
    if (h.state === "purged") return { status: 410, body: { reason: "purged" } };
    const released = await deps.store.purgeHuddle(h.id, { at: now(), by: "admin" });
    if (released === null) return { status: 410, body: { reason: "purged" } };
    freezing.delete(h.id);
    deps.rooms?.discardWhere((room) => isRoomOfHuddle(room, h.id), "this Huddle was deleted by the server's administrator", "huddle_purged");
    return { status: 200, body: { huddleId: h.id, purged: true } };
  }

  /** Admin: allow `identity` to create Huddles. The personal code is returned ONCE. */
  async function addHost(identity: string, addedBy: string): Promise<{ identity: string; code: string }> {
    const id = normaliseIdentity(identity);
    const code = newCode(random);
    await deps.store.upsertHuddleHost({ identity: id, codeHash: await hashSecret(normaliseCode(code)), addedAt: now(), addedBy });
    return { identity: id, code };
  }

  /** List Huddle control-room chat messages (`open`, `finishing`, or `finished`). */
  async function listChat(a: { huddleId: string; authorization?: string; before?: number; limit?: number }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const h = await deps.store.getHuddle(a.huddleId);
    if (!h) return { status: 404, body: { reason: "no such Huddle" } };
    if (h.state === "purged") return { status: 410, body: { reason: "purged" } };
    if (!hasChatStore(deps.store)) return { status: 200, body: { messages: [], hasMore: false } };
    const page = await deps.store.listChatMessages(huddleControlRoom(h.id), { before: a.before, limit: a.limit });
    return { status: 200, body: page };
  }

  /** Post a chat message to an open Huddle and fan it out to live control-room peers. */
  async function postChat(a: { huddleId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const auth = await bearer(a.authorization, a.huddleId);
    if (!auth.ok) return { status: auth.status, body: { reason: auth.reason } };
    const h = await deps.store.getHuddle(a.huddleId);
    if (!h) return { status: 404, body: { reason: "no such Huddle" } };
    if (h.state === "purged") return { status: 410, body: { reason: "purged" } };
    if (h.state !== "open") return { status: 409, body: { reason: "chat is closed — this Huddle is finished" } };
    const req = HuddleChatPostRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "message body must be 1–4000 characters" } };
    const msg: ChatMessage = {
      id: req.data.id ?? random(12).toString("hex"),
      room: huddleControlRoom(h.id),
      sender: auth.claims.identity,
      senderName: auth.claims.identity,
      body: req.data.body,
      at: now(),
      ...(req.data.replyTo !== undefined ? { replyTo: req.data.replyTo } : {}),
      ...(req.data.docId !== undefined ? { docId: req.data.docId } : {}),
      ...(req.data.page !== undefined ? { page: req.data.page } : {}),
    };
    if (hasChatStore(deps.store)) {
      await deps.store.appendChatMessage(msg);
    }
    for (const sub of controlSubs.get(h.id) ?? []) {
      sub.send({ t: "chatMessage", message: msg });
    }
    return { status: 201, body: { message: msg } };
  }

  return {
    create, join, admitToRoom, onJoin, onActivity, writeGate, writeGateNow, putDocument, getDocument, updateDocument, addHost, shutdown,
    finish, cancel, putArtifact, complete, reopen, remove, setRetention, getFinal,
    mintLinks, listLinks, revokeLink, resolveDownload,
    listInvites, putInvite, removeInvite, setMode, setPresenter, presenterAt, follow,
    listChat, postChat,
    setVerification, warnPurges, adminList, adminRekey, adminRemove,
  };
}

function sameViewport(a?: PresenterViewport, b?: PresenterViewport): boolean {
  return a?.zoom === b?.zoom && a?.x === b?.x && a?.y === b?.y && a?.fit === b?.fit;
}

export type HuddleService = ReturnType<typeof createHuddleService>;

/**
 * The ticket and code-lookup secret, created on first start and kept in the data
 * directory with owner-only permissions.
 *
 * ⚠ Persisted, not per-process: a secret regenerated on restart would invalidate every
 * ticket AND every stored code lookup, so no existing Huddle could be joined again.
 * ⚠ Not an environment variable, because nothing outside this server needs it — and a
 * secret that does not have to be typed cannot be typed into the wrong place.
 */
export function loadOrCreateHuddleSecret(dataDir: string): string {
  const path = join(dataDir, "huddle.secret");
  if (existsSync(path)) {
    const s = readFileSync(path, "utf8").trim();
    if (s.length >= 64) return s;
    throw new Error(`${path} exists but is too short to be a secret — refusing to guess`);
  }
  const s = randomBytes(32).toString("hex");
  writeFileSync(path, s + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return s;
}
