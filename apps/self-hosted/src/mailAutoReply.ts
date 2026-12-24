/**
 * Self-hosted 24/7 Mail Auto-Reply service for Amalgative Mail v0.2.32+.
 *
 * Encrypts per-account IMAP/SMTP passwords at rest with AES-256-GCM using a
 * dedicated HKDF-derived key bound via AAD to `(ownerId, email, protocol)`.
 * Enforces RFC 3834 loop prevention and deduplicates replies per `(account, sender)`
 * for `cooldownDays` (clamped 1..90).
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { MailAutoReplyRuleRecord, SqliteStore } from "@amalgative/storage";
import nodemailer from "nodemailer";
import { fetchInboxHeaders, type ImapFetchedMessage, type ImapPollOptions } from "./imapClient.ts";
import { isMailbox, normaliseAddress, scrub } from "./mail.ts";

export const MAX_AUTO_REPLY_AGE_SECS = 7 * 86_400;

const BLOCKED_LOCAL_PARTS = [
  "noreply",
  "no-reply",
  "no_reply",
  "donotreply",
  "do-not-reply",
  "do_not_reply",
  "mailer-daemon",
  "postmaster",
  "bounce",
  "bounces",
  "notifications",
  "notification",
  "automated",
  "auto-reply",
  "autoreply",
  "daemon",
  "listserv",
  "majordomo",
] as const;

const SUPPRESS_HEADERS = [
  "x-auto-response-suppress",
  "auto-response-suppress",
  "x-autoreply",
  "x-autorespond",
  "list-id",
  "list-unsubscribe",
  "list-post",
  "list-owner",
  "list-help",
  "mailing-list",
  "feedback-id",
] as const;

const SUPPRESS_PRECEDENCE = new Set(["bulk", "junk", "list", "auto_reply", "autoreply"]);

export function deriveAutoReplyKey(serverSecret: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(serverSecret, "utf8"),
      Buffer.from("amalgative-mail-auto-reply", "utf8"),
      Buffer.from("aes-256-gcm-v1", "utf8"),
      32,
    ),
  );
}

export function encryptCredential(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

export function decryptCredential(key: Buffer, encoded: string, aad: string): string {
  const parts = encoded.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("corrupt encrypted credential format");
  }
  const iv = Buffer.from(parts[1]!, "base64");
  const tag = Buffer.from(parts[2]!, "base64");
  const ct = Buffer.from(parts[3]!, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function headerValue(headers: readonly [string, string][], name: string): string | undefined {
  const needle = name.toLowerCase();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === needle) return v;
  }
  return undefined;
}

export function extractBareEmail(raw: string): string {
  const trimmed = raw.trim();
  const angle = /<([^<>]+)>/.exec(trimmed);
  const candidate = (angle ? angle[1]! : trimmed).trim().toLowerCase();
  return candidate;
}

export function isAutomatedLocalPart(addr: string): boolean {
  const at = addr.indexOf("@");
  if (at <= 0) return true;
  const local = addr.slice(0, at).toLowerCase();
  return BLOCKED_LOCAL_PARTS.some(
    (p) => local === p || local.startsWith(`${p}+`) || local.startsWith(`${p}-`) || local.startsWith(`${p}.`),
  );
}

/**
 * RFC 3834 loop-prevention check matching `lamb-mail/crates/lm-app/src/auto_reply.rs`.
 * Returns the lowercase bare recipient email iff safe to auto-reply, or `null`.
 */
export function shouldAutoReply(
  ownEmail: string,
  senderHeader: string,
  rawHeaders: readonly [string, string][],
): string | null {
  const autoSub = headerValue(rawHeaders, "auto-submitted");
  if (autoSub !== undefined) {
    const v = autoSub.trim().toLowerCase();
    if (v !== "" && v !== "no") return null;
  }

  const prec = headerValue(rawHeaders, "precedence");
  if (prec !== undefined && SUPPRESS_PRECEDENCE.has(prec.trim().toLowerCase())) {
    return null;
  }

  for (const h of SUPPRESS_HEADERS) {
    const v = headerValue(rawHeaders, h);
    if (v !== undefined && v.trim() !== "") return null;
  }

  const rp = headerValue(rawHeaders, "return-path");
  if (rp !== undefined) {
    const t = rp.trim();
    if (t === "" || t === "<>") return null;
  }

  const replyTo = headerValue(rawHeaders, "reply-to");
  let target = "";
  if (replyTo && !replyTo.includes(",")) {
    const cand = extractBareEmail(replyTo);
    if (isMailbox(cand)) target = cand;
  }
  if (!target) {
    target = extractBareEmail(senderHeader);
  }
  if (!target || !isMailbox(target)) return null;
  if (target === normaliseAddress(ownEmail)) return null;
  if (isAutomatedLocalPart(target)) return null;
  return target;
}

const oneLine = (s: string): string => s.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim();

export interface BuiltAutoReplyMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  headers: Record<string, string>;
}

export function buildAutoReplyMessage(opts: {
  ownEmail: string;
  displayName: string;
  to: string;
  ruleSubject: string;
  ruleBody: string;
  origSubject?: string;
  messageIdHdr?: string;
  referencesHdr?: string;
}): BuiltAutoReplyMessage {
  const own = normaliseAddress(opts.ownEmail);
  const dn = oneLine(opts.displayName);
  const from = dn && !dn.includes("<") && !dn.includes(">") ? `"${dn.replace(/"/g, '\\"')}" <${own}>` : own;

  let subject = oneLine(opts.ruleSubject);
  if (!subject) {
    const orig = oneLine(opts.origSubject ?? "");
    if (!orig) subject = "Auto-Reply: Out of Office";
    else if (orig.toLowerCase().startsWith("re:")) subject = orig;
    else subject = `Re: ${orig}`;
  }

  const headers: Record<string, string> = {
    "Auto-Submitted": "auto-replied",
    "X-Auto-Response-Suppress": "All",
  };
  const mid = oneLine(opts.messageIdHdr ?? "");
  if (mid) headers["In-Reply-To"] = mid;
  const refs = [oneLine(opts.referencesHdr ?? ""), mid].filter(Boolean).join(" ").trim();
  if (refs) headers["References"] = refs;

  return {
    from,
    to: opts.to,
    subject,
    text: opts.ruleBody,
    headers,
  };
}

export interface SmtpSendOptions {
  host: string;
  port: number;
  tls: "implicit" | "starttls";
  username: string;
  password: string;
  message: BuiltAutoReplyMessage;
}

async function defaultSendSmtp(opts: SmtpSendOptions): Promise<void> {
  const transport = nodemailer.createTransport(
    {
      host: opts.host,
      port: opts.port,
      secure: opts.tls === "implicit",
      requireTLS: opts.tls === "starttls",
      auth: { user: opts.username, pass: opts.password },
      tls: { minVersion: "TLSv1.2" },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      logger: false,
      debug: false,
    },
    { disableFileAccess: true, disableUrlAccess: true },
  );
  try {
    await transport.sendMail({
      from: opts.message.from,
      to: opts.message.to,
      subject: opts.message.subject,
      text: opts.message.text,
      headers: opts.message.headers,
    });
  } finally {
    transport.close();
  }
}

export interface AutoReplyDto {
  configured: true;
  email: string;
  enabled: boolean;
  startUtc: number | null;
  endUtc: number | null;
  subject: string;
  body: string;
  cooldownDays: number;
  contactsOnly: boolean;
  hasCredentials: boolean;
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
  repliedCount: number;
  lastPollAt: number | null;
  lastError: string | null;
  updatedAt: number;
}

export function ruleToDto(store: SqliteStore, rec: MailAutoReplyRuleRecord): AutoReplyDto {
  return {
    configured: true,
    email: rec.email,
    enabled: rec.enabled,
    startUtc: rec.startUtc,
    endUtc: rec.endUtc,
    subject: rec.subject,
    body: rec.body,
    cooldownDays: rec.cooldownDays,
    contactsOnly: rec.contactsOnly,
    hasCredentials: Boolean(rec.imapPassEnc && rec.smtpPassEnc),
    imap: { host: rec.imapHost, port: rec.imapPort },
    smtp: { host: rec.smtpHost, port: rec.smtpPort },
    repliedCount: store.countMailAutoReplyLog(rec.ownerId, rec.email),
    lastPollAt: rec.lastPollAt,
    lastError: rec.lastError,
    updatedAt: rec.updatedAt,
  };
}

export interface MailAutoReplyServiceDeps {
  store: SqliteStore;
  secret: string;
  pollIntervalSeconds?: number;
  fetchInbox?: (opts: ImapPollOptions) => Promise<ImapFetchedMessage[]>;
  sendSmtp?: (opts: SmtpSendOptions) => Promise<void>;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

export interface MailAutoReplyService {
  encryptPassword(ownerId: string, email: string, proto: "imap" | "smtp", password: string): string;
  decryptPassword(ownerId: string, email: string, proto: "imap" | "smtp", encoded: string): string;
  pollRule(rule: MailAutoReplyRuleRecord, nowSec?: number): Promise<{ sent: number; skipped: number; error: string | null }>;
  pollAll(nowSec?: number): Promise<void>;
  start(): void;
  shutdown(): void;
}

export function createMailAutoReplyService(deps: MailAutoReplyServiceDeps): MailAutoReplyService {
  const key = deriveAutoReplyKey(deps.secret);
  const fetchInbox = deps.fetchInbox ?? fetchInboxHeaders;
  const sendSmtp = deps.sendSmtp ?? defaultSendSmtp;
  const intervalMs = Math.max(0, (deps.pollIntervalSeconds ?? 60) * 1000);
  let timer: NodeJS.Timeout | null = null;
  let running = false;

  const aadFor = (ownerId: string, email: string, proto: "imap" | "smtp") =>
    `${ownerId}\u0000${normaliseAddress(email)}\u0000${proto}`;

  const encryptPassword = (ownerId: string, email: string, proto: "imap" | "smtp", password: string) =>
    encryptCredential(key, password, aadFor(ownerId, email, proto));

  const decryptPassword = (ownerId: string, email: string, proto: "imap" | "smtp", encoded: string) =>
    decryptCredential(key, encoded, aadFor(ownerId, email, proto));

  async function pollRule(
    rule: MailAutoReplyRuleRecord,
    nowSec = Math.floor(Date.now() / 1000),
  ): Promise<{ sent: number; skipped: number; error: string | null }> {
    if (!rule.enabled || !rule.body.trim()) return { sent: 0, skipped: 0, error: null };
    if (rule.startUtc !== null && nowSec < rule.startUtc) return { sent: 0, skipped: 0, error: null };
    if (rule.endUtc !== null && nowSec > rule.endUtc) return { sent: 0, skipped: 0, error: null };
    if (!rule.imapPassEnc || !rule.smtpPassEnc || !rule.imapHost || !rule.smtpHost) {
      return { sent: 0, skipped: 0, error: null };
    }

    let imapPass = "";
    let smtpPass = "";
    let sent = 0;
    let skipped = 0;
    try {
      imapPass = decryptPassword(rule.ownerId, rule.email, "imap", rule.imapPassEnc);
      smtpPass = decryptPassword(rule.ownerId, rule.email, "smtp", rule.smtpPassEnc);
      const minDateSec = Math.max(
        rule.enabledAt > 0 ? rule.enabledAt - 60 : nowSec - MAX_AUTO_REPLY_AGE_SECS,
        nowSec - MAX_AUTO_REPLY_AGE_SECS,
      );
      const messages = await fetchInbox({
        host: rule.imapHost,
        port: rule.imapPort,
        tls: rule.imapTls,
        username: rule.imapUser || rule.email,
        password: imapPass,
        sinceSec: minDateSec,
      });

      const allowedSet = rule.contactsOnly
        ? new Set(rule.allowedContacts.map((c) => normaliseAddress(c)))
        : null;
      const cooldownSecs = Math.min(90, Math.max(1, rule.cooldownDays)) * 86_400;

      for (const msg of messages) {
        let msgSec = msg.internalDateSec;
        if (msgSec === null) {
          const dateHdr = headerValue(msg.headers, "date");
          const parsed = dateHdr ? Date.parse(dateHdr) : NaN;
          if (Number.isFinite(parsed)) msgSec = Math.floor(parsed / 1000);
        }
        if (msgSec === null) {
          skipped += 1;
          continue;
        }
        if (rule.enabledAt > 0 && msgSec < rule.enabledAt - 60) {
          skipped += 1;
          continue;
        }
        if (nowSec - msgSec > MAX_AUTO_REPLY_AGE_SECS) {
          skipped += 1;
          continue;
        }

        const fromHdr = headerValue(msg.headers, "from") ?? "";
        const target = shouldAutoReply(rule.email, fromHdr, msg.headers);
        if (!target) {
          skipped += 1;
          continue;
        }
        if (allowedSet && !allowedSet.has(target)) {
          skipped += 1;
          continue;
        }
        const prev = deps.store.getMailAutoReplyLogEntry(rule.ownerId, rule.email, target);
        if (prev && prev.repliedAt + cooldownSecs > nowSec) {
          skipped += 1;
          continue;
        }

        const reply = buildAutoReplyMessage({
          ownEmail: rule.email,
          displayName: rule.displayName,
          to: target,
          ruleSubject: rule.subject,
          ruleBody: rule.body,
          origSubject: headerValue(msg.headers, "subject"),
          messageIdHdr: headerValue(msg.headers, "message-id"),
          referencesHdr: headerValue(msg.headers, "references"),
        });

        await sendSmtp({
          host: rule.smtpHost,
          port: rule.smtpPort,
          tls: rule.smtpTls,
          username: rule.smtpUser || rule.email,
          password: smtpPass,
          message: reply,
        });
        deps.store.recordMailAutoReplySent(rule.ownerId, rule.email, target, msg.uid, nowSec);
        sent += 1;
      }

      deps.store.updateMailAutoReplyPollStatus(rule.ownerId, rule.email, {
        lastPollAt: nowSec,
        lastError: null,
      });
      return { sent, skipped, error: null };
    } catch (e) {
      const secrets = [imapPass, smtpPass]
        .filter((s) => s.length > 0)
        .flatMap((s) => [s, Buffer.from(s, "utf8").toString("base64")]);
      const msg = scrub(e instanceof Error ? e.message : String(e), secrets).slice(0, 300);
      deps.store.updateMailAutoReplyPollStatus(rule.ownerId, rule.email, {
        lastPollAt: nowSec,
        lastError: msg,
      });
      deps.onLog?.("warn", `auto-reply poll failed for ${rule.email}: ${msg}`);
      return { sent, skipped, error: msg };
    }
  }

  async function pollAll(nowSec = Math.floor(Date.now() / 1000)): Promise<void> {
    if (running) return;
    running = true;
    try {
      const rules = deps.store.listEnabledMailAutoReplyRules();
      for (const rule of rules) {
        await pollRule(rule, nowSec);
      }
    } finally {
      running = false;
    }
  }

  function start(): void {
    if (timer || intervalMs <= 0) return;
    timer = setInterval(() => {
      void pollAll().catch(() => {});
    }, intervalMs);
    timer.unref?.();
  }

  function shutdown(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { encryptPassword, decryptPassword, pollRule, pollAll, start, shutdown };
}
