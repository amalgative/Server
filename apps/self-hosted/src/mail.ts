/**
 * Email for Huddles — `docs/HUDDLE.md` §A9 (and §A3.3's verification codes), §A11 step 9.
 *
 * A STANDALONE module: nothing here is wired into `server.ts` yet. It gives the owning
 * session five things, each tested directly without a socket:
 *
 * 1. **Settings** — `parseMailSettings` reads `AMED_SMTP_URL` / `AMED_MAIL_FROM` /
 *    `AMED_PUBLIC_URL` into a typed config, or "off".
 * 2. **The five messages** of §A9.2, as PURE builders returning `{ subject, text }`.
 * 3. **`mayMail`** — the ONE place that decides whether an address may be mailed, and
 *    the only source of the permit `send` requires.
 * 4. **A mailer** over `nodemailer` (owner, 2026-09-23 — §A12 Q-A6 (a)).
 * 5. **Verification-code state** (§A3.3) as pure functions over a record the owning
 *    session stores.
 *
 * ## ⚠⚠ The rule this file exists to make impossible to skip
 *
 * **Never mail an unverified, self-declared address** (§A9.2). In open mode anybody
 * holding the code types any address they like; mailing it would make this server a
 * relay that sends mail to whoever an anonymous joiner names. So `send` does not take a
 * `to` at all — it takes a `MailPermit`, and a permit comes only from `mayMail`, which
 * checks the address against what the HOST declared (the invite list), what was PROVED
 * (a verified attendee), or who the host is. Permits are checked at RUNTIME against a
 * module-private registry, so a cast (`{ to } as MailPermit`) is refused, not trusted;
 * and each is SINGLE-USE, because a permit is a decision about now — an invite revoked
 * after it was issued must not still be mailable with it.
 *
 * ## ⚠⚠ The SMTP URL carries a password
 *
 * It is never logged, never echoed, never put in an error. `parseMailSettings` never
 * interpolates the input into a message (`new URL()`'s own error does, so it is never
 * surfaced); `mailStatusLine` is the redacted form for a boot log; and every error a
 * send returns passes through `scrub`, which removes the password in every encoding an
 * SMTP exchange puts it in.
 *
 * ## ⚠ Mail off is a working state, not an error
 *
 * Without `AMED_SMTP_URL` every send returns `{ ok: false, reason: "off" }` and contacts
 * nothing. The builders still work (they need only `AMED_PUBLIC_URL`), so the owning
 * session can hand the same text to the host's Redline to copy (§A9.2: *"The feature
 * degrades; it never pretends it sent something."*).
 */

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";

/* ── settings (§A9.1) ──────────────────────────────────────────────────────── */

export interface SmtpSettings {
  host: string;
  port: number;
  /** `smtps://` — TLS from the first byte (implicit TLS, normally 465). */
  secure: boolean;
  /** Absent = the relay takes mail without AUTH (a LAN relay allowlisted by address). */
  auth?: { user: string; pass: string };
}

export type MailConfig =
  | { mode: "off"; publicUrl: string | null }
  | { mode: "on"; smtp: SmtpSettings; from: string; publicUrl: string | null };

export type MailSettingsResult = { ok: true; config: MailConfig } | { ok: false; errors: string[] };

export interface MailSettingsInput {
  smtpUrl?: string | undefined;
  mailFrom?: string | undefined;
  publicUrl?: string | undefined;
}

const SMTP_URL_SHAPE = "expected smtps://user:pass@host:465 or smtp://user:pass@host:587";

/**
 * Parse the three settings. Returns EVERY problem at once, so an admin fixing a config
 * does not restart the server once per mistake.
 *
 * ⚠⚠ No message here contains the SMTP URL or any part of it but the scheme. A
 * malformed URL is exactly the case where the admin is most likely to paste the error
 * into a support ticket.
 */
export function parseMailSettings(input: MailSettingsInput): MailSettingsResult {
  const errors: string[] = [];

  let publicUrl: string | null = null;
  const pub = (input.publicUrl ?? "").trim();
  if (pub) {
    const p = parsePublicUrl(pub);
    if (p.ok) publicUrl = p.url;
    else errors.push(p.error);
  }

  const raw = (input.smtpUrl ?? "").trim();
  if (!raw) return errors.length ? { ok: false, errors } : { ok: true, config: { mode: "off", publicUrl } };

  const smtp = parseSmtpUrl(raw);
  if (typeof smtp === "string") errors.push(smtp);

  const from = (input.mailFrom ?? "").trim();
  if (!from) errors.push("AMED_MAIL_FROM is required when AMED_SMTP_URL is set — the address mail is sent from, e.g. \"Amalgative Huddle\" <huddle@firm.example>");
  else if (!isValidFrom(from)) errors.push("AMED_MAIL_FROM is not an address — expected huddle@firm.example or \"Name\" <huddle@firm.example>, on one line");

  if (errors.length || typeof smtp === "string") return { ok: false, errors };
  return { ok: true, config: { mode: "on", smtp, from, publicUrl } };
}

function parseSmtpUrl(raw: string): SmtpSettings | string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    /* ⚠ `new URL()`'s TypeError carries the input — password included. Never surface it. */
    return `AMED_SMTP_URL is not a valid URL (${SMTP_URL_SHAPE})`;
  }
  if (u.protocol !== "smtp:" && u.protocol !== "smtps:") {
    return `AMED_SMTP_URL must start with smtp:// or smtps:// (${SMTP_URL_SHAPE})`;
  }
  if (!u.hostname) return `AMED_SMTP_URL names no host (${SMTP_URL_SHAPE})`;
  if (u.search || u.hash || (u.pathname && u.pathname !== "/")) {
    return "AMED_SMTP_URL must be only scheme, credentials, host and port — no path, ?options or #fragment";
  }
  const secure = u.protocol === "smtps:";
  const port = u.port ? Number(u.port) : secure ? 465 : 587;
  let user: string;
  let pass: string;
  try {
    user = decodeURIComponent(u.username);
    pass = decodeURIComponent(u.password);
  } catch {
    return "AMED_SMTP_URL's user name or password is not valid percent-encoding — encode @ as %40, : as %3A";
  }
  if (pass && !user) return "AMED_SMTP_URL has a password but no user name";
  const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
  return { host, port, secure, ...(user ? { auth: { user, pass } } : {}) };
}

/** The normalised URL (no trailing slash), or why not. */
function parsePublicUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false as const, error });
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return no("AMED_PUBLIC_URL is not a valid URL — expected e.g. https://review.firm.example:8788");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return no("AMED_PUBLIC_URL must start with https:// or http://");
  if (u.username || u.password) return no("AMED_PUBLIC_URL must not carry a user name or password — it is printed in every mail");
  if (u.search || u.hash) return no("AMED_PUBLIC_URL must not carry ?query or #fragment");
  /* ⚠ The default bind address. A wiring that builds this from `config.host` would send
     every recipient to an address that means "this machine" — theirs. */
  if (u.hostname === "0.0.0.0" || u.hostname === "[::]") return no("AMED_PUBLIC_URL names an unspecified address (0.0.0.0 / ::), which no recipient can reach — use the name people reach this server by");
  return { ok: true, url: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

/**
 * One boot-log line that says whether mail is on and where it goes, WITHOUT the
 * password. ⚠ The owning session logs THIS, never `config.smtpUrl`.
 */
export function mailStatusLine(config: MailConfig): string {
  const pub = config.publicUrl ? `links point at ${config.publicUrl}` : "no AMED_PUBLIC_URL — mails with links are refused";
  if (config.mode === "off") return `email: off (AMED_SMTP_URL is empty); ${pub}`;
  const s = config.smtp;
  const who = s.auth ? ` as ${s.auth.user}` : " (no AUTH)";
  return `email: on via ${s.secure ? "smtps" : "smtp"}://${s.host}:${s.port}${who}, from ${config.from}; ${pub}`;
}

/* ── addresses ─────────────────────────────────────────────────────────────── */

/**
 * ONE mailbox, nothing else. ⚠⚠ Deliberately strict: `nodemailer` would read
 * `"a@x.example, b@y.example"` as TWO recipients, so a looser check turns one permitted
 * address into a relay for a second. No spaces, commas, angle brackets, quotes or line
 * breaks — a display name is never part of a recipient here.
 */
const MAILBOX_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
export function isMailbox(s: string): boolean {
  return s.length <= 254 && MAILBOX_RE.test(s);
}
export const normaliseAddress = (s: string): string => s.trim().toLowerCase();

function isValidFrom(from: string): boolean {
  /* ⚠ The ONE line-break guard: a From header with a break in it is a second header. */
  if (/[\r\n]/.test(from)) return false;
  const m = /^(?:"[^"]*"\s*|[^<>"]*?\s*)<([^<>\s]+)>$/.exec(from);
  return isMailbox(m ? m[1]! : from);
}

/* ── mayMail: the rule (§A9.2 ⚠⚠) ──────────────────────────────────────────── */

export const MAIL_PURPOSES = ["invite", "verification", "finished", "reopened", "purgeWarning"] as const;
export type MailPurpose = (typeof MAIL_PURPOSES)[number];

/**
 * What the server KNOWS about who may be mailed, straight from storage. ⚠ The caller
 * passes stored facts, never a label it chose ("this one is an invitee"): a label is
 * exactly what a careless call site would get wrong.
 */
export interface MailAudience {
  /** The Huddle's invite list (`huddle_invites`) — addresses the HOST declared. */
  invites: readonly { email: string; verifiedAt?: number | null | undefined }[];
  /** Open-mode attendees whose address was PROVED by a §A3.3 code. ⚠ No table holds these yet. */
  verifiedAttendees: readonly { email: string; verifiedAt?: number | null | undefined }[];
  /** The host's mail address, if the host gave one. ⚠ `huddles.host` is a name OR an email. */
  hostEmail?: string | null | undefined;
}

export type AnyMailPurpose = MailPurpose | "signIn";

export type MailRefusal = "not-an-address" | "not-invited" | "unverified" | "not-the-host" | "not-allowed";

declare const permitBrand: unique symbol;
/** Proof that `mayMail` said yes to THIS address for THIS purpose. Single-use. */
export interface MailPermit {
  readonly [permitBrand]: true;
  readonly to: string;
  readonly purpose: AnyMailPurpose;
}
/* ⚠⚠ The registry is what makes a permit unforgeable at runtime. Module-private: nothing
   outside this file can add to it. A WeakSet, so a permit dropped unused is collected. */
const issued = new WeakSet<object>();

export type MayMail = { ok: true; permit: MailPermit } | { ok: false; reason: MailRefusal; message: string };

/**
 * May the server mail `to` for `purpose`? The ONLY source of a `MailPermit`.
 *
 * | Purpose | Who may receive it |
 * |---|---|
 * | invite | an address on the invite list (the host named it) |
 * | verification | an address on the invite list — §A3.3 verifies "an invited address" |
 * | finished, reopened | the invite list, or an attendee whose address was PROVED |
 * | purgeWarning | the host's address |
 *
 * ⚠⚠ **An open-mode attendee who was never verified is refused for EVERY purpose,
 * verification included** — mailing a code to a typed address IS mailing an
 * unverified, self-declared address. See the report on §A9.2: as written, that makes
 * the spec's "open-mode attendees are mailed only after verification" unreachable, and
 * the owner must decide it; this file keeps the strict reading until they do.
 */
export function mayMail(to: string, purpose: MailPurpose, audience: MailAudience): MayMail {
  const addr = normaliseAddress(to);
  if (!isMailbox(addr)) return { ok: false, reason: "not-an-address", message: "not a single mail address" };
  const invited = audience.invites.some((i) => normaliseAddress(i.email) === addr);
  /* ⚠ `typeof … === "number"`: a SQLite NULL arrives as null, and null is not a proof. */
  const proved = audience.verifiedAttendees.some((a) => normaliseAddress(a.email) === addr && typeof a.verifiedAt === "number");

  let yes: boolean;
  let reason: MailRefusal;
  switch (purpose) {
    case "invite":
    case "verification":
      yes = invited;
      reason = "not-invited";
      break;
    case "finished":
    case "reopened":
      yes = invited || proved;
      reason = "unverified";
      break;
    case "purgeWarning":
      yes = !!audience.hostEmail && normaliseAddress(audience.hostEmail) === addr;
      reason = "not-the-host";
      break;
  }
  if (!yes) {
    const message =
      reason === "not-invited"
        ? "only an address the host invited may be sent this"
        : reason === "unverified"
          ? "an address nobody has proved is never mailed — it may have been typed by anyone"
          : "only the host is sent this";
    return { ok: false, reason, message };
  }
  const permit = Object.freeze({ to: addr, purpose }) as unknown as MailPermit;
  issued.add(permit);
  return { ok: true, permit };
}

/** Dedicated permit issuer for opt-in self-hosted sign-in OTP/magic-link mail. */
export function mayMailSignIn(to: string, opts: { allowed: boolean }): MayMail {
  const addr = normaliseAddress(to);
  if (!isMailbox(addr)) return { ok: false, reason: "not-an-address", message: "not a single mail address" };
  if (!opts.allowed) return { ok: false, reason: "not-allowed", message: "this email address is not permitted to sign in on this server" };
  const permit = Object.freeze({ to: addr, purpose: "signIn" }) as unknown as MailPermit;
  issued.add(permit);
  return { ok: true, permit };
}

/* ── the five messages (§A9.2) ─────────────────────────────────────────────── */

export interface BuiltMail {
  kind: AnyMailPurpose | "test";
  subject: string;
  text: string;
  /** Optional structured headers (e.g. `X-Amalgative-*`), CR/LF-sanitized. */
  headers?: Record<string, string>;
}

/** Build validated, CR/LF-free `X-Amalgative-*` headers for native client deep-link banners. */
export function buildAmalgativeHeaders(opts: {
  kind: "sign_request" | "huddle" | "planroom" | "mention" | "otp";
  serverUrl?: string | null;
  openUri?: string | null;
  resourceId?: string | null;
}): Record<string, string> {
  const clean = (v: string): string => v.replace(/[\r\n\0]+/g, " ").trim();
  const out: Record<string, string> = {
    "X-Amalgative-Kind": clean(opts.kind),
  };
  if (opts.serverUrl && opts.serverUrl.trim()) {
    out["X-Amalgative-Server"] = clean(opts.serverUrl).replace(/\/+$/, "");
  }
  if (opts.openUri && opts.openUri.trim()) {
    out["X-Amalgative-Open-Uri"] = clean(opts.openUri);
  }
  if (opts.resourceId && opts.resourceId.trim()) {
    out["X-Amalgative-Resource-Id"] = clean(opts.resourceId);
  }
  return out;
}
export type Built = { ok: true; mail: BuiltMail } | { ok: false; error: string };

const NO_PUBLIC_URL =
  "this mail contains a link, and AMED_PUBLIC_URL is not set — the server cannot know the name recipients reach it by (NAT, Tailscale), so it will not guess one";

/** Subjects are one line. ⚠ A title with a line break must not become a second header. */
const oneLine = (s: string): string => s.replace(/[\r\n\t\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();

/** A date nobody can misread across time zones: "Friday 23 October 2026 (UTC)". */
export function formatMailDate(ms: number): string {
  const d = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(ms);
  return `${d.replace(",", "")} (UTC)`;
}

const ROLE_WORDS = { view: "view the drawings", markup: "view and mark up the drawings", manage: "mark up and manage the Huddle" } as const;
const PLANROOM_ROLE_WORDS = { view: "view the shared files", markup: "view and mark up the shared files", manage: "manage files and invites in the Plan Room" } as const;

export interface InviteInput {
  title: string;
  /** The host's name as they gave it. */
  hostName: string;
  /**
   * The Huddle's join code, in the clear. ⚠ The server stores only its HASH (§A3), so
   * the host's Redline must supply it with the invite request.
   */
  code: string;
  role?: keyof typeof ROLE_WORDS;
  /** Whether the Huddle has a password. ⚠ Never the password itself — see `buildInvite`. */
  hasPassword: boolean;
  publicUrl: string | null;
}

/**
 * The invite. ⚠⚠ **It never contains the password** (§A9.2): it says the host will
 * tell them. There is no password field to fill, and the server could not fill one
 * anyway — it keeps only a scrypt hash.
 */
export function buildInvite(i: InviteInput): Built {
  if (!i.publicUrl) return { ok: false, error: NO_PUBLIC_URL };
  const title = oneLine(i.title);
  const host = oneLine(i.hostName);
  /* ⚠ No join LINK (`/h/<code>`): nothing serves one, Redline has no URL scheme to receive
     it, and a code in a URL is a code in every proxy log and browser history on the way. */
  const lines = [
    `${host} has invited you to a Huddle in Amalgative Redline: "${title}".`,
    ...(i.role ? ["", `You will be able to ${ROLE_WORDS[i.role]}.`] : []),
    "",
    "Open Redline, choose Join a Huddle, and enter:",
    `  Server: ${i.publicUrl}`,
    `  Code:   ${i.code}`,
    ...(i.hasPassword ? ["", "This Huddle has a password. The host will tell you the password — it is never sent by email."] : []),
    "",
    `Redline must be on a network that can reach ${new URL(i.publicUrl).host}. If it cannot connect, ask ${host}.`,
  ];
  const base = i.publicUrl.replace(/\/+$/, "");
  const openUri = `amalgative://open?${new URLSearchParams({ server: base, kind: "huddle", code: i.code }).toString()}`;
  return {
    ok: true,
    mail: {
      kind: "invite",
      subject: oneLine(`Invitation: ${title}`),
      text: lines.join("\n"),
      headers: buildAmalgativeHeaders({ kind: "huddle", serverUrl: base, openUri }),
    },
  };
}

/** Plan Room invite email — same safety guarantees as `buildInvite`. */
export function buildPlanroomInvite(i: InviteInput): Built {
  if (!i.publicUrl) return { ok: false, error: NO_PUBLIC_URL };
  const title = oneLine(i.title);
  const host = oneLine(i.hostName);
  const lines = [
    `${host} has invited you to a Plan Room in Amalgative Redline: "${title}".`,
    ...(i.role ? ["", `You will be able to ${PLANROOM_ROLE_WORDS[i.role]}.`] : []),
    "",
    "Open Redline, choose Join a Plan Room, and enter:",
    `  Server: ${i.publicUrl}`,
    `  Code:   ${i.code}`,
    ...(i.hasPassword ? ["", "This Plan Room has a password. The host will tell you the password — it is never sent by email."] : []),
    "",
    `Redline must be on a network that can reach ${new URL(i.publicUrl).host}. If it cannot connect, ask ${host}.`,
  ];
  const base = i.publicUrl.replace(/\/+$/, "");
  const openUri = `amalgative://open?${new URLSearchParams({ server: base, kind: "planroom", code: i.code }).toString()}`;
  return {
    ok: true,
    mail: {
      kind: "invite",
      subject: oneLine(`Plan Room Invitation: ${title}`),
      text: lines.join("\n"),
      headers: buildAmalgativeHeaders({ kind: "planroom", serverUrl: base, openUri }),
    },
  };
}

export const VERIFICATION_CODE_TTL_MS = 10 * 60_000;
export const VERIFICATION_MAX_ATTEMPTS = 5;

/** The verification code (§A3.3). No link, so it needs no `AMED_PUBLIC_URL`. */
export function buildVerificationCode(i: { title: string; code: string }): Built {
  if (!/^\d{6}$/.test(i.code)) return { ok: false, error: "a verification code is exactly 6 digits" };
  const title = oneLine(i.title);
  const mins = VERIFICATION_CODE_TTL_MS / 60_000;
  const text = [
    `Your code for joining "${title}" is:`,
    "",
    `  ${i.code}`,
    "",
    `Type it into Redline. It works once, for ${mins} minutes.`,
    "",
    "If you did not just try to join this Huddle, ignore this mail — somebody typed your address, and without this code they cannot use it.",
  ].join("\n");
  return { ok: true, mail: { kind: "verification", subject: `${i.code} is your Huddle code`, text } };
}

export interface FinishedInput {
  title: string;
  round: number;
  /**
   * One entry per artifact, each carrying the path of a download link (`/d/<token>`)
   * minted for THIS recipient (§A9.2: one link per recipient and artifact, so revoking
   * one person's access does not revoke everyone's). ⚠ `/d/`, never `/p/` — the sheet
   * route refuses a download token, so a `/p/` link here would be dead on arrival.
   */
  downloads: readonly { name: string; kind: "annotated" | "flattened" | "report"; path: string }[];
  /** `huddles.purge_at`. `null` = kept until the host deletes it. */
  purgeAt: number | null;
  publicUrl: string | null;
}

/** The finish notice. ⚠ States the date the links stop working (§A9.2). */
export function buildFinished(i: FinishedInput): Built {
  if (!i.publicUrl) return { ok: false, error: NO_PUBLIC_URL };
  const base = i.publicUrl;
  const title = oneLine(i.title);
  const label = { annotated: "with markups", flattened: "flattened", report: "report" } as const;
  const docs = i.downloads.map((d) => `  ${oneLine(d.name)} (${label[d.kind]}): ${base}${d.path}`);
  const until =
    i.purgeAt === null
      ? "These links work until the host deletes the Huddle."
      : `These links stop working on ${formatMailDate(i.purgeAt)}, when the Huddle is deleted. Download what you need before then.`;
  const text = [
    `"${title}" is finished${i.round > 1 ? ` (round ${i.round})` : ""}. Nobody can change its markups now.`,
    "",
    "Downloads:",
    ...docs,
    "",
    until,
  ].join("\n");
  return { ok: true, mail: { kind: "finished", subject: oneLine(`Finished: ${title}`), text } };
}

export interface ReopenedInput {
  title: string;
  round: number;
  /** In the clear, supplied by the host's Redline — the server keeps only the hash. */
  code: string;
  publicUrl: string | null;
}
/* ⚠ Like the invite: the server and the code as text, never a `/h/<code>` link. */

export function buildReopened(i: ReopenedInput): Built {
  if (!i.publicUrl) return { ok: false, error: NO_PUBLIC_URL };
  const title = oneLine(i.title);
  const text = [
    `"${title}" has been reopened for round ${i.round}. Markups can be added again.`,
    "",
    "Open Redline, choose Join a Huddle, and enter:",
    `  Server: ${i.publicUrl}`,
    `  Code:   ${i.code}`,
    "",
    `Round ${i.round - 1}'s downloads stay as they were.`,
  ].join("\n");
  const base = i.publicUrl.replace(/\/+$/, "");
  const openUri = `amalgative://open?${new URLSearchParams({ server: base, kind: "huddle", code: i.code }).toString()}`;
  return {
    ok: true,
    mail: {
      kind: "reopened",
      subject: oneLine(`Reopened (round ${i.round}): ${title}`),
      text,
      headers: buildAmalgativeHeaders({ kind: "huddle", serverUrl: base, openUri }),
    },
  };
}

/** To the host, 3 days before purge (§A8). No link, so no `AMED_PUBLIC_URL` needed. */
export function buildPurgeWarning(i: { title: string; purgeAt: number }): Built {
  const title = oneLine(i.title);
  const when = formatMailDate(i.purgeAt);
  const text = [
    `Your Huddle "${title}" will be deleted on ${when}: its drawings, markups, downloads and links.`,
    "",
    "To keep it longer, open it in Redline and change how long it is kept — a later date, or keep it until you delete it. Reopening it also stops the deletion.",
  ].join("\n");
  return { ok: true, mail: { kind: "purgeWarning", subject: oneLine(`Deleted on ${when}: ${title}`), text } };
}

/* ── the mailer ────────────────────────────────────────────────────────────── */

export type SendResult = { ok: true } | { ok: false; reason: "off" | "refused" | "failed"; error: string };

/** What the mailer needs from a transport. `nodemailer`'s by default; a fake in tests. */
export interface MailTransport {
  sendMail(m: {
    from: string;
    to: string;
    subject: string;
    text: string;
    headers?: Record<string, string>;
  }): Promise<{ rejected?: unknown[] | undefined }>;
}

export interface Mailer {
  /** False when `AMED_SMTP_URL` is empty. The owning session shows copyable text instead. */
  enabled: boolean;
  /** Attendee and host mail. ⚠ Takes a permit, never an address — see `mayMail`. */
  send(req: { permit: MailPermit; mail: BuiltMail }): Promise<SendResult>;
  /**
   * The admin page's **Send test email** (§A9.1). ⚠ The one path that takes an address
   * directly, so its route MUST require the admin token; its content is fixed.
   */
  sendTest(to: string): Promise<SendResult>;
}

/** Sign-in 6-digit OTP and optional one-click magic link email. */
export function buildSignInMail(i: { code: string; magicUrl?: string | null; expiresMinutes: number; serverUrl?: string | null }): BuiltMail {
  const lines = [
    `Your Amalgative sign-in code is: ${oneLine(i.code)}`,
    "",
    `It expires in ${i.expiresMinutes} minutes and works once.`,
  ];
  if (i.magicUrl) {
    lines.push("", "Or open this link in your browser to finish signing in:", `  ${i.magicUrl}`);
  }
  lines.push("", "If you did not ask to sign in, you can ignore this email.");
  return {
    kind: "signIn",
    subject: "Your Amalgative sign-in code",
    text: lines.join("\n"),
    headers: buildAmalgativeHeaders({
      kind: "otp",
      serverUrl: i.serverUrl ?? null,
    }),
  };
}

/** The test mail's fixed content — exported so the admin route can say what it sent. */
export const TEST_MAIL = {
  subject: "Amalgative server: test email",
  text: "This is a test from your Amalgative collaboration server. If you are reading it, Huddle mail works.",
} as const;

export const OFF_ERROR = "email is not set up on this server (AMED_SMTP_URL is empty), so nothing was sent";

/** Timeouts, so a relay that accepts the connection and then says nothing cannot hang a request. */
const TIMEOUTS = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000, dnsTimeout: 15_000 };

function nodemailerTransport(s: SmtpSettings): MailTransport {
  return nodemailer.createTransport(
    {
      host: s.host,
      port: s.port,
      secure: s.secure,
      /* ⚠⚠ With credentials, STARTTLS is REQUIRED: a relay that does not offer it (or a
         man in the middle who strips it) gets no AUTH, so the password never crosses the
         wire in clear. Without credentials it stays opportunistic, for a LAN relay. */
      requireTLS: !s.secure && !!s.auth,
      ...(s.auth ? { auth: { user: s.auth.user, pass: s.auth.pass } } : {}),
      tls: { minVersion: "TLSv1.2" },
      logger: false,
      debug: false,
      ...TIMEOUTS,
    },
    /* We send text only; these make sure no message can ever pull a file or a URL in. */
    { disableFileAccess: true, disableUrlAccess: true },
  );
}

export function createMailer(config: MailConfig, deps: { transport?: (s: SmtpSettings) => MailTransport } = {}): Mailer {
  if (config.mode === "off") {
    const off = async (): Promise<SendResult> => ({ ok: false, reason: "off", error: OFF_ERROR });
    return { enabled: false, send: off, sendTest: off };
  }
  const transport = (deps.transport ?? nodemailerTransport)(config.smtp);
  const secrets = secretsOf(config.smtp);
  const from = config.from;

  async function deliver(to: string, mail: BuiltMail): Promise<SendResult> {
    try {
      /* ⚠ No `oneLine` here, deliberately: nodemailer itself flattens a line break in a
         header (mutation-measured 2026-09-23 — a second guard here was never reachable).
         `mail.test.ts` pins that property of the dependency; the builders flatten too,
         because their text is also the copyable fallback where nodemailer is not involved. */
      const info = await transport.sendMail({
        from,
        to,
        subject: mail.subject,
        text: mail.text,
        ...(mail.headers && Object.keys(mail.headers).length > 0 ? { headers: mail.headers } : {}),
      });
      if (info.rejected && info.rejected.length) return { ok: false, reason: "failed", error: "the mail server refused the recipient" };
      return { ok: true };
    } catch (e) {
      const err = e as { code?: unknown; message?: unknown };
      const code = typeof err.code === "string" ? `${err.code}: ` : "";
      return { ok: false, reason: "failed", error: scrub(`${code}${String(err.message ?? e)}`, secrets) };
    }
  }

  return {
    enabled: true,
    async send({ permit, mail }) {
      /* ⚠⚠ Runtime, not only the type: a cast cannot mint a permit. */
      if (!issued.has(permit)) return { ok: false, reason: "refused", error: "no permit from mayMail — this address was never approved" };
      issued.delete(permit);
      if (mail.kind !== permit.purpose) return { ok: false, reason: "refused", error: `permit is for a ${permit.purpose} mail, not ${mail.kind}` };
      return deliver(permit.to, mail);
    },
    async sendTest(to) {
      const addr = normaliseAddress(to);
      if (!isMailbox(addr)) return { ok: false, reason: "refused", error: "not a single mail address" };
      return deliver(addr, { kind: "test", ...TEST_MAIL });
    },
  };
}

/**
 * Every form the password takes on an SMTP connection: raw, percent-encoded (as in the
 * URL), base64 alone (AUTH LOGIN) and inside `\0user\0pass` (AUTH PLAIN).
 */
function secretsOf(s: SmtpSettings): string[] {
  if (!s.auth?.pass) return [];
  const { user, pass } = s.auth;
  const b64 = (x: string) => Buffer.from(x, "utf8").toString("base64");
  return [pass, encodeURIComponent(pass), b64(pass), b64(`\u0000${user}\u0000${pass}`)].filter((x) => x.length > 0);
}

/** ⚠⚠ Remove every secret from a string that is about to leave this module. Longest first, so no fragment survives. */
export function scrub(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join("[redacted]");
  return out;
}

/* ── the audit (§A9.2: every mail sent or failed is recorded) ──────────────── */

/**
 * The `what`/`detail` of a `huddle_events` row for one send. ⚠ Never the body: a
 * verification code, a join code or a link token in the audit would be a copy of a
 * secret in a table the host can read.
 */
export function mailEvent(purpose: MailPurpose, to: string, result: SendResult): { what: "mail"; detail: string } {
  const outcome = result.ok ? "sent" : result.reason === "off" ? "not sent (email off)" : `${result.reason}: ${result.error}`;
  return { what: "mail", detail: `${purpose} to ${normaliseAddress(to)} — ${outcome}` };
}

/* ── verification codes (§A3.3) ────────────────────────────────────────────── */

/**
 * What the owning session stores per (Huddle, address) while a code is outstanding.
 * ⚠ The CODE is not in it — only a keyed hash bound to the Huddle and the address, so a
 * copied table does not verify anybody, and a code sent to one address cannot verify
 * another.
 */
export interface VerificationChallenge {
  codeHash: string;
  sentAt: number;
  expiresAt: number;
  attemptsLeft: number;
}

export const VERIFICATION_RESEND_AFTER_MS = 60_000;
export const VERIFICATION_MAX_SENDS_PER_HOUR = 5;

const codeHashOf = (secret: string, huddleId: string, email: string, code: string): string =>
  createHmac("sha256", secret).update(`verify\u0000${huddleId}\u0000${normaliseAddress(email)}\u0000${code}`).digest("base64url");

/** A fresh 6-digit code, uniformly drawn (leading zeros kept), and the challenge to store. */
export function newVerificationCode(
  a: { secret: string; huddleId: string; email: string; now: number },
  draw: (max: number) => number = (max) => randomInt(0, max),
): { code: string; challenge: VerificationChallenge } {
  const code = String(draw(1_000_000)).padStart(6, "0");
  return {
    code,
    challenge: { codeHash: codeHashOf(a.secret, a.huddleId, a.email, code), sentAt: a.now, expiresAt: a.now + VERIFICATION_CODE_TTL_MS, attemptsLeft: VERIFICATION_MAX_ATTEMPTS },
  };
}

export type VerificationCheck =
  | { ok: true }
  /** `challenge` is what to store now; `null` = delete it (expired or out of attempts). */
  | { ok: false; reason: "expired" | "wrong" | "exhausted"; challenge: VerificationChallenge | null };

/**
 * Check one attempt. ⚠ On success the caller DELETES the challenge — a code works once.
 * ⚠ The attempt is spent BEFORE the comparison's answer is used, so five guesses are
 * five, however they are interleaved.
 */
export function checkVerificationCode(
  c: VerificationChallenge,
  a: { secret: string; huddleId: string; email: string; attempt: string; now: number },
): VerificationCheck {
  if (!(a.now < c.expiresAt)) return { ok: false, reason: "expired", challenge: null };
  if (c.attemptsLeft <= 0) return { ok: false, reason: "exhausted", challenge: null };
  const attemptsLeft = c.attemptsLeft - 1;
  const want = Buffer.from(c.codeHash);
  const got = Buffer.from(codeHashOf(a.secret, a.huddleId, a.email, a.attempt.replace(/\s/g, "")));
  if (got.length === want.length && timingSafeEqual(got, want)) return { ok: true };
  if (attemptsLeft <= 0) return { ok: false, reason: "exhausted", challenge: null };
  return { ok: false, reason: "wrong", challenge: { ...c, attemptsLeft } };
}

/**
 * May another code be SENT to this address now? ⚠ Even an invited address can be
 * flooded: anyone holding the code can type it and ask for mail. At most one per
 * minute and five per hour, per (Huddle, address). `recentSends` = epoch ms of earlier
 * sends; the owning session keeps the last hour of them.
 */
export function mayResendVerification(recentSends: readonly number[], now: number): { ok: true } | { ok: false; retryAt: number } {
  const lastHour = recentSends.filter((t) => t > now - 3_600_000).sort((x, y) => x - y);
  const last = lastHour[lastHour.length - 1];
  if (last !== undefined && now - last < VERIFICATION_RESEND_AFTER_MS) return { ok: false, retryAt: last + VERIFICATION_RESEND_AFTER_MS };
  if (lastHour.length >= VERIFICATION_MAX_SENDS_PER_HOUR) return { ok: false, retryAt: lastHour[0]! + 3_600_000 };
  return { ok: true };
}
