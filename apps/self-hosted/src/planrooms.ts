/**
 * The Plan Room on a self-hosted server — `docs/PLANROOM.md`.
 *
 * Kept out of `server.ts` so every rule is tested directly, as `huddles.ts` is. The server
 * wires the HTTP routes under `/planrooms`, the authorizer's Plan Room branch
 * (`admitToRoom`), the room write gate (`writeGate`) and the live registry (`onJoin`).
 *
 * ## ⚠⚠ Joined like a Huddle — and deliberately not a Huddle
 *
 * The secrets are Huddle's (scrypt code, password and host key; a keyed code lookup), the
 * roles are Huddle's, the "who may create" list is Huddle's. But a Plan Room ticket is a
 * DIFFERENT ticket: tagged `kind: "planroom"` and signed with a key DERIVED for Plan Rooms
 * from the server's secret. A Huddle ticket therefore never opens a Plan Room and a Plan
 * Room ticket never opens a Huddle — each checker refuses the other's signature before it
 * reads a claim.
 *
 * ## ⚠⚠ What a name is worth here — unchanged, and it must not look changed
 *
 * `identity` is a string the joiner TYPES. Anyone holding the code (and password) who
 * types an invited address receives that person's role; anyone who types a check-out
 * holder's name holds their lock. `verified` is always `false` (§3.2). Only the HOST is
 * proven — by the host key, never by the name.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  BreakCheckoutRequestSchema,
  CheckoutRequestSchema,
  CreateFolderRequestSchema,
  CreatePlanroomRequestSchema,
  DeleteFolderRequestSchema,
  FileNameSchema,
  FilePatchRequestSchema,
  FolderPathSchema,
  HuddleChatPostRequestSchema,
  JoinPlanroomRequestSchema,
  MoveFolderRequestSchema,
  PlanroomInviteRemoveSchema,
  PlanroomInviteRequestSchema,
  PlanroomModeRequestSchema,
  PlanroomSettingsRequestSchema,
  CreateShareRequestSchema,
  StartHuddleRequestSchema,
  PublishedLinkSchema,
  RevokeShareRequestSchema,
  hashSecret as tokenHash,
  linkVerdict,
  parsePlanroomShareTarget,
  planroomControlRoom,
  planroomLinkPrefix,
  planroomShareTarget,
  type ChatMessage,
  type LinkRefusal,
  isStaleCheckout,
  isWellFormedPlanroomRoom,
  lockModeAllowed,
  mayTakePlanroom,
  mayWriteMarkups,
  parseRoomId,
  planroomFileRoom,
  planroomIdOfRoom,
  type ErrorCode,
  type PlanroomAction,
  type PlanroomRole,
  type PlanroomStateFrame,
  type ServerMsg,
  type WireRole,
} from "@amalgative/protocol";
import {
  hasChatStore,
  isRoomOfPlanroom,
  type PublishedLinkStore,
  type HuddleStore,
  type PlanroomCapableStore,
  type PlanroomFileRecord,
  type PlanroomRecord,
  type CheckoutRecord,
} from "@amalgative/storage";
import { hashSecret, newCode, normaliseCode, normaliseIdentity, roundSnapshotKey, secretMatches, wireRoleOf } from "./huddles.ts";
import { buildPlanroomInvite, isMailbox, mailEvent, mayMail, type Built, type Mailer } from "./mail.ts";

/** A ticket lives ten minutes and is re-minted by joining again — Huddle's TTL. */
export const PLANROOM_TICKET_TTL_MS = 10 * 60_000;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function b32(random: (n: number) => Buffer, n: number): string {
  const bytes = random(n);
  let s = "";
  for (let i = 0; i < n; i++) s += BASE32[bytes[i]! % 32];
  return s;
}
export const newPlanroomId = (random: (n: number) => Buffer = randomBytes): string => `pr-${b32(random, 16)}`;
export const newFileId = (random: (n: number) => Buffer = randomBytes): string => `f-${b32(random, 12)}`;

/* ── tickets ───────────────────────────────────────────────────────────────── */

export interface PlanroomTicketClaims {
  kind: "planroom";
  v: 1;
  planroomId: string;
  identity: string;
  role: PlanroomRole;
  exp: number;
}

/**
 * The Plan Room ticket key, DERIVED from the server's secret. ⚠ Not the secret itself: a
 * Huddle ticket is an HMAC under the raw secret, so signing Plan Room tickets under the
 * same key would make every Huddle ticket's signature valid input here, leaving only the
 * `kind` tag between them. With a derived key the signatures themselves differ.
 */
const ticketKey = (secret: string): string => createHmac("sha256", secret).update("planroom-ticket-key/v1").digest("hex");

function sign(key: string, claims: PlanroomTicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8");
  return `${body.toString("base64url")}.${createHmac("sha256", key).update(body).digest().toString("base64url")}`;
}

export function checkPlanroomTicket(secret: string, token: string, now: number): { ok: true; claims: PlanroomTicketClaims } | { ok: false; reason: string } {
  const dot = token.indexOf(".");
  if (dot < 1) return { ok: false, reason: "no Plan Room ticket" };
  const body = Buffer.from(token.slice(0, dot), "base64url");
  const sig = Buffer.from(token.slice(dot + 1), "base64url");
  const want = createHmac("sha256", ticketKey(secret)).update(body).digest();
  if (sig.length !== want.length || !timingSafeEqual(sig, want)) return { ok: false, reason: "bad Plan Room ticket" };
  let c: PlanroomTicketClaims;
  try {
    c = JSON.parse(body.toString("utf8")) as PlanroomTicketClaims;
  } catch {
    return { ok: false, reason: "bad Plan Room ticket" };
  }
  if (c.kind !== "planroom" || c.v !== 1) return { ok: false, reason: "not a Plan Room ticket" };
  if (!(c.exp > now)) return { ok: false, reason: "Plan Room ticket expired — join again" };
  return { ok: true, claims: c };
}

/* ── the service ───────────────────────────────────────────────────────────── */

export interface PlanroomContext {
  kind: "planroom";
  planroomId: string;
  room: string;
  identity: string;
  role: PlanroomRole;
}
const isPlanroomContext = (c: unknown): c is PlanroomContext =>
  typeof c === "object" && c !== null && (c as { kind?: unknown }).kind === "planroom";

interface Sub {
  send(msg: ServerMsg): void;
  identity: string;
  /** At admission. ⚠ Only `host` is final; every other role is re-resolved when it matters. */
  role: PlanroomRole;
  clientId: string;
  room: string;
}

export interface PlanroomServiceDeps {
  store: PlanroomCapableStore & HuddleStore;
  /** The server's persisted secret (`loadOrCreateHuddleSecret`); Plan Room keys are derived from it. */
  secret: string;
  /** `AMED_HOST_CODE` — Huddle's shared host code; the same list decides who may create. */
  hostCode: string;
  /** The server's data directory — what `storedAt` names (§64.14). */
  dataDir: string;
  now?: () => number;
  random?: (n: number) => Buffer;
  rooms?: {
    discardWhere(pred: (roomId: string) => boolean, message: string, code?: ErrorCode): string[];
    kick(roomId: string, clientId: string): boolean;
  };
  /** Where share links live (§7) — the server's published-link store. Absent: sharing answers 501. */
  links?: { store: PublishedLinkStore; workspaceId: string };
  /** `AMED_PUBLIC_URL`, validated. Present: a minted link comes back as a full URL too. */
  publicUrl?: string | null;
  /** Optional vouched `ams_...` session verifier so Mail/clients can upload using session tokens. */
  resolveSession?: (rawToken: string) => { identity: string } | null;
  /**
   * Huddle creation, for "start a Huddle from these files" (§64.4) — the Huddle service's
   * own `create`, so a Huddle started here obeys every rule a Huddle started anywhere does.
   * Absent: that route answers 501.
   */
  huddles?: { create(raw: unknown, opts: { admin: boolean }): Promise<Reply> };
  mailer?: Mailer;
}

export type Reply = { status: number; body: unknown };

const isPdf = (b: Uint8Array) => b.length >= 5 && Buffer.from(b.subarray(0, 5)).toString("latin1") === "%PDF-";
const SHA256_RE = /^[0-9a-f]{64}$/;

/** "Checked out by sam@x since 2026-09-20" — the sentence every refusal must carry (§64.3). */
export function holderLine(c: Pick<CheckoutRecord, "holder" | "since" | "mode">): string {
  const lock = c.mode === "document" ? "whole-document lock" : "drawing lock";
  return `Checked out by ${c.holder} since ${new Date(c.since).toISOString().slice(0, 10)} (${lock})`;
}

export function createPlanroomService(deps: PlanroomServiceDeps) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const lookupOf = (code: string) => createHmac("sha256", deps.secret).update(`planroom-code:${normaliseCode(code)}`).digest("hex");
  /* ⚠ The same work for "no such code" as for a real one: a fast no is itself an answer. */
  const dummyHash = hashSecret(randomBytes(16).toString("hex"));
  let storedFolder: string;
  try { storedFolder = realpathSync(deps.dataDir); } catch { storedFolder = deps.dataDir; }
  const storedAt = { kind: "self-hosted" as const, folder: storedFolder };
  const event = (planroomId: string, who: string, what: string, detail?: unknown) =>
    deps.store.appendPlanroomEvent({ planroomId, at: now(), who, what, ...(detail === undefined ? {} : { detail: typeof detail === "string" ? detail : JSON.stringify(detail) }) });

  /** Huddle's rule, verbatim: the admin, the shared host code, or THIS identity's personal code. */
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
    const parsed = CreatePlanroomRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: 400, body: { reason: "bad request", issues: parsed.error.issues.map((i) => i.path.join(".")) } };
    const req = parsed.data;
    if (!(await mayCreate(req.identity, req.hostCode, opts.admin))) return { status: 403, body: { reason: "not-a-host" } };
    const t = now();
    const code = newCode(random);
    const hostKey = random(32).toString("base64url");
    const rec: PlanroomRecord = {
      id: newPlanroomId(random), title: req.title, host: normaliseIdentity(req.identity),
      hostKeyHash: await hashSecret(hostKey), mode: req.mode, openRole: req.openRole,
      codeHash: await hashSecret(normaliseCode(code)), codeLookup: lookupOf(code),
      ...(req.password ? { passwordHash: await hashSecret(req.password) } : {}),
      state: "open", lockMode: req.lockMode, retentionDays: req.retentionDays, staleDays: req.staleDays, createdAt: t, updatedAt: t,
    };
    await deps.store.createPlanroom(rec);
    await event(rec.id, rec.host, "create", opts.admin ? "by admin" : undefined);
    return { status: 201, body: { planroomId: rec.id, code, hostKey } };
  }

  /** ⚠⚠ Validity before password, and "no such code" answers exactly like a wrong one. */
  async function join(raw: unknown): Promise<Reply> {
    const parsed = JoinPlanroomRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: 400, body: { reason: "bad request" } };
    const req = parsed.data;
    const p = await deps.store.findPlanroomByCodeLookup(lookupOf(req.code));
    if (!p) {
      await secretMatches("x", await dummyHash);
      return { status: 401, body: { reason: "bad-code" } };
    }
    if (!(await secretMatches(normaliseCode(req.code), p.codeHash))) return { status: 401, body: { reason: "bad-code" } };
    if (p.state === "deleted") return { status: 410, body: { reason: "deleted", ...(p.deletedAt ? { deletedAt: p.deletedAt } : {}) } };
    if (p.passwordHash) {
      if (!req.password) return { status: 401, body: { reason: "password-required" } };
      if (!(await secretMatches(req.password, p.passwordHash))) return { status: 401, body: { reason: "password-wrong" } };
    }
    const identity = normaliseIdentity(req.identity);
    const isHost = !!req.hostKey && (await secretMatches(req.hostKey, p.hostKeyHash));
    const role = await currentRole(p, identity, isHost);
    if (!role) return { status: 401, body: { reason: "not-invited" } };
    const t = now();
    const ticket = sign(ticketKey(deps.secret), { kind: "planroom", v: 1, planroomId: p.id, identity, role, exp: t + PLANROOM_TICKET_TTL_MS });
    await event(p.id, identity, "join", role);
    return {
      status: 200,
      body: { planroomId: p.id, ticket, role, verified: false, title: p.title, state: p.state, lockMode: p.lockMode, storedAt },
    };
  }

  /**
   * A person's role NOW — Huddle's `currentRole`. A ticket lives ten minutes and a socket
   * for hours; a demotion or removal must hold from the next thing they do. Only `host`,
   * proved by the key, is taken from the ticket. `null` = not in it.
   */
  async function currentRole(p: PlanroomRecord, identity: string, isHost: boolean): Promise<PlanroomRole | null> {
    if (isHost) return "host";
    const invite = (await deps.store.listPlanroomInvites(p.id)).find((i) => i.email === identity);
    if (invite) return invite.role;
    return p.mode === "open" ? p.openRole : null;
  }

  /** The ticket (or vouched `ams_...` session) on an HTTP call, for THIS Plan Room, with the role re-resolved. */
  async function asRole(authorization: string | undefined, planroomId: string, action: PlanroomAction): Promise<{ ok: true; claims: PlanroomTicketClaims; p: PlanroomRecord } | { ok: false; reply: Reply }> {
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (token.startsWith("ams_") && deps.resolveSession) {
      const sess = deps.resolveSession(token);
      if (!sess) return { ok: false, reply: { status: 401, body: { reason: "invalid session" } } };
      const p = await deps.store.getPlanroom(planroomId);
      if (!p || p.state === "deleted") return { ok: false, reply: { status: 410, body: { reason: "deleted" } } };
      const id = normaliseIdentity(sess.identity);
      const role = await currentRole(p, id, id === p.host);
      if (!role) return { ok: false, reply: { status: 403, body: { reason: "you are not in this Plan Room" } } };
      if (!mayTakePlanroom(role, action)) return { ok: false, reply: { status: 403, body: { reason: `your role in this Plan Room (${role}) cannot do that` } } };
      return {
        ok: true,
        claims: { kind: "planroom", v: 1, planroomId: p.id, identity: id, role, exp: now() + 60_000 },
        p,
      };
    }
    const t = checkPlanroomTicket(deps.secret, token, now());
    if (!t.ok) return { ok: false, reply: { status: 401, body: { reason: t.reason } } };
    /* ⚠ A ticket is for ONE Plan Room. */
    if (t.claims.planroomId !== planroomId) return { ok: false, reply: { status: 403, body: { reason: "this ticket is for a different Plan Room" } } };
    const p = await deps.store.getPlanroom(planroomId);
    if (!p || p.state === "deleted") return { ok: false, reply: { status: 410, body: { reason: "deleted" } } };
    const role = await currentRole(p, t.claims.identity, t.claims.role === "host");
    if (!role) return { ok: false, reply: { status: 403, body: { reason: "you are no longer in this Plan Room" } } };
    if (!mayTakePlanroom(role, action)) return { ok: false, reply: { status: 403, body: { reason: `your role in this Plan Room (${role}) cannot do that` } } };
    return { ok: true, claims: { ...t.claims, role }, p };
  }

  /* ── reading ─────────────────────────────────────────────────────────────── */

  function checkoutView(c: CheckoutRecord | undefined, p: PlanroomRecord) {
    if (!c) return null;
    return { holder: c.holder, since: c.since, mode: c.mode, ...(c.note ? { note: c.note } : {}), stale: isStaleCheckout(c.since, p.staleDays, now()) };
  }

  async function fileView(f: PlanroomFileRecord, p: PlanroomRecord) {
    const cur = (await deps.store.listVersions(p.id, f.fileId)).find((v) => v.version === f.currentVersion);
    return {
      fileId: f.fileId, folder: f.folder, name: f.name, position: f.position, currentVersion: f.currentVersion,
      pdfHash: cur?.pdfHash ?? "", bytes: cur?.bytes ?? 0, checkout: checkoutView(f.checkout, p),
    };
  }

  /** `GET /planrooms/:id` — the whole tree, the caller's role, the settings, where it is. */
  async function summary(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    const files = await Promise.all((await deps.store.listFiles(g.p.id)).map((f) => fileView(f, g.p)));
    return {
      status: 200,
      body: {
        planroomId: g.p.id, title: g.p.title, state: g.p.state, role: g.claims.role, mode: g.p.mode, lockMode: g.p.lockMode,
        retentionDays: g.p.retentionDays, staleDays: g.p.staleDays, storedAt, verified: false,
        folders: await deps.store.listFolders(g.p.id), files,
      },
    };
  }

  /** A version's PDF. `ETag` is its hash; `If-None-Match` answers 304 (§6's "compare first"). */
  async function getPdf(a: { planroomId: string; fileId: string; version?: string | null; authorization?: string; ifNoneMatch?: string }): Promise<{ status: number; body: unknown; pdf?: Uint8Array; etag?: string; version?: number }> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    const f = await deps.store.getFile(g.p.id, a.fileId);
    if (!f) return { status: 404, body: { reason: "no such file" } };
    const n = a.version === undefined || a.version === null || a.version === "" ? f.currentVersion : Number(a.version);
    if (!Number.isInteger(n) || n < 1) return { status: 400, body: { reason: "a version is a whole number" } };
    const v = (await deps.store.listVersions(g.p.id, f.fileId)).find((x) => x.version === n);
    if (!v) return { status: 404, body: { reason: "no such version" } };
    /* ⚠ A version retention removed says so — "removed", with the date — never a bare 404. */
    if (v.removedAt !== undefined) return { status: 410, body: { reason: "removed-by-retention", removedAt: v.removedAt } };
    const etag = `"${v.pdfHash}"`;
    if (a.ifNoneMatch === etag) return { status: 304, body: null, etag, version: n };
    const pdf = await deps.store.getBlob(`pdf/${v.pdfHash}`);
    if (!pdf) return { status: 500, body: { reason: "the version's file is missing on the server" } };
    return { status: 200, body: null, pdf, etag, version: n };
  }

  /** §64.5: every version newest first — who, when, the note, the size — and the current one marked. */
  async function versions(a: { planroomId: string; fileId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    const f = await deps.store.getFile(g.p.id, a.fileId);
    if (!f) return { status: 404, body: { reason: "no such file" } };
    const list = (await deps.store.listVersions(g.p.id, f.fileId)).map((v) => ({
      version: v.version, author: v.author, at: v.at, ...(v.note ? { note: v.note } : {}), bytes: v.bytes, pdfHash: v.pdfHash,
      current: v.version === f.currentVersion, ...(v.removedAt !== undefined ? { removedAt: v.removedAt } : {}),
    }));
    const markupSets = (await deps.store.listMarkupSets(g.p.id)).filter((m) => m.fileId === f.fileId)
      .map((m) => ({ id: m.id, fileId: m.fileId, version: m.version, name: m.name, huddleId: m.huddleId, round: m.round, markups: m.markups, at: m.at }));
    const reviews = (await deps.store.listReviews(g.p.id)).filter((r) => r.fileId === f.fileId)
      .map((r) => ({ version: r.version, huddleId: r.huddleId, docId: r.docId, at: r.at, by: r.by }));
    return { status: 200, body: { fileId: f.fileId, name: f.name, currentVersion: f.currentVersion, checkout: checkoutView(f.checkout, g.p), versions: list, markupSets, reviews } };
  }

  /* ── the tree ────────────────────────────────────────────────────────────── */

  const FOLDER_REFUSALS: Record<string, [number, string]> = {
    gone: [410, "deleted"],
    exists: [409, "that folder already exists"],
    missing: [404, "no such folder"],
    "no-parent": [409, "the folder it goes in does not exist"],
    "not-empty": [409, "only an empty folder can be deleted — move or delete what is in it first"],
    "into-itself": [409, "a folder cannot be moved into itself"],
  };

  async function folderOp(a: { planroomId: string; authorization?: string; body: unknown; op: "create" | "move" | "delete" }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "editFolders");
    if (!g.ok) return g.reply;
    let r;
    if (a.op === "create") {
      const req = CreateFolderRequestSchema.safeParse(a.body);
      if (!req.success) return { status: 400, body: { reason: "not a folder path" } };
      r = await deps.store.createFolder(g.p.id, req.data.path, g.claims.identity, now());
      if (r.ok) await event(g.p.id, g.claims.identity, "create-folder", req.data.path);
    } else if (a.op === "move") {
      const req = MoveFolderRequestSchema.safeParse(a.body);
      if (!req.success) return { status: 400, body: { reason: "not a folder path" } };
      r = await deps.store.moveFolder(g.p.id, req.data.from, req.data.to);
      if (r.ok) await event(g.p.id, g.claims.identity, "move-folder", req.data);
    } else {
      const req = DeleteFolderRequestSchema.safeParse(a.body);
      if (!req.success) return { status: 400, body: { reason: "not a folder path" } };
      r = await deps.store.deleteFolder(g.p.id, req.data.path);
      if (r.ok) await event(g.p.id, g.claims.identity, "delete-folder", req.data.path);
    }
    if (!r.ok) { const [status, reason] = FOLDER_REFUSALS[r.reason]!; return { status, body: { reason } }; }
    void notifyControl(g.p.id);
    return { status: 200, body: { ok: true, folders: await deps.store.listFolders(g.p.id) } };
  }

  /**
   * Add a file — its version 1. The route has ALREADY streamed the body under the cap and
   * hashed it; this checks the client's hash against what arrived, and records it.
   * ⚠⚠ The CLIENT's hash is required and must match: a version is a claim about bytes, and
   * the server stores exactly the bytes the uploader meant or nothing.
   */
  async function addFile(a: { planroomId: string; folder: string | null; name: string | null; claimedSha256: string | null; note: string | null; bytes: Uint8Array; sha256: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "addFile");
    if (!g.ok) return g.reply;
    const folder = a.folder ?? "/";
    if (!FolderPathSchema.safeParse(folder).success) return { status: 400, body: { reason: "not a folder path" } };
    if (!a.name || !FileNameSchema.safeParse(a.name).success) return { status: 400, body: { reason: "a file needs a name (no / or \\)" } };
    const bad = checkBytes(a.bytes, a.sha256, a.claimedSha256);
    if (bad) return bad;
    if (a.note !== null && a.note.length > 2000) return { status: 400, body: { reason: "a note is at most 2000 characters" } };
    const fileId = newFileId(random);
    const t = now();
    const r = await deps.store.addFile({
      planroomId: g.p.id, fileId, folder, name: a.name, addedBy: g.claims.identity, addedAt: t, pdfHash: a.sha256, bytes: a.bytes.length,
      ...(a.note ? { note: a.note } : {}),
    }, a.bytes);
    if (!r.ok) {
      if (r.reason === "gone") return { status: 410, body: { reason: "deleted" } };
      if (r.reason === "no-folder") return { status: 409, body: { reason: "no such folder" } };
      if (r.reason === "name-taken") return { status: 409, body: { reason: "a file with that name is already in that folder" } };
      return { status: 500, body: { reason: "internal" } };
    }
    await event(g.p.id, g.claims.identity, "add-file", { fileId, folder, name: a.name });
    void notifyControl(g.p.id);
    return { status: 201, body: { fileId, folder, name: a.name, version: 1, pdfHash: a.sha256, bytes: a.bytes.length } };
  }

  /** The three checks every upload passes: the client's hash, the bytes' hash, the PDF magic. */
  function checkBytes(bytes: Uint8Array, sha256: string, claimed: string | null): Reply | null {
    if (!claimed || !SHA256_RE.test(claimed)) return { status: 400, body: { reason: "send the sha256 of the bytes (?sha256=<64 hex>)" } };
    if (claimed !== sha256) return { status: 422, body: { reason: "the bytes received do not match the sha256 sent — nothing was stored", received: sha256 } };
    if (!isPdf(bytes)) return { status: 415, body: { reason: "that is not a PDF" } };
    return null;
  }

  /** Rename, move or reorder a file (Manage). Its id — and so its markups — never change. */
  async function patchFile(a: { planroomId: string; fileId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "editFile");
    if (!g.ok) return g.reply;
    const req = FilePatchRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "not a file change", issues: req.error.issues.map((i) => i.path.join(".")) } };
    const r = await deps.store.patchFile(g.p.id, a.fileId, req.data);
    if (!r.ok) {
      const map: Record<string, [number, string]> = { gone: [410, "deleted"], missing: [404, "no such file"], "no-folder": [409, "no such folder"], "name-taken": [409, "a file with that name is already in that folder"] };
      const [status, reason] = map[r.reason]!;
      return { status, body: { reason } };
    }
    await event(g.p.id, g.claims.identity, "edit-file", { fileId: a.fileId, ...req.data });
    void notifyControl(g.p.id);
    return { status: 200, body: await fileView(r.file, g.p) };
  }

  /**
   * Delete a file (Manage) — every version, its markups, its links. ⚠ Refused while it is
   * checked out, naming the holder: deleting a file someone is revising is how their work
   * disappears. Live connections to its room are dropped.
   */
  async function deleteFile(a: { planroomId: string; fileId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "deleteFile");
    if (!g.ok) return g.reply;
    const r = await deps.store.deleteFile(g.p.id, a.fileId);
    if (!r.ok) {
      if (r.reason === "checked-out") return { status: 409, body: { reason: `${holderLine(r.checkout)} — it cannot be deleted while it is checked out`, checkout: checkoutView(r.checkout, g.p) } };
      return r.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such file" } };
    }
    const room = planroomFileRoom(g.p.id, a.fileId);
    deps.rooms?.discardWhere((id) => id === room, "this file was deleted from the Plan Room", "unauthorized");
    roomSubs.delete(room);
    await event(g.p.id, g.claims.identity, "delete-file", a.fileId);
    void notifyControl(g.p.id);
    return { status: 200, body: { ok: true } };
  }

  /* ── check-out and check-in (§64.3, docs/PLANROOM.md §4) ─────────────────── */

  /**
   * Take the lock (Markup). The mode is the Plan Room's unless the person TIGHTENS it; a
   * looser one is refused (§64.3). ⚠ Two people pressing Check out together: the store
   * re-checks inside its transaction, so exactly one wins and the other is told who.
   */
  async function checkout(a: { planroomId: string; fileId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "checkOut");
    if (!g.ok) return g.reply;
    const req = CheckoutRequestSchema.safeParse(a.body ?? {});
    if (!req.success) return { status: 400, body: { reason: "send { mode?: drawing | document, note? }" } };
    const mode = req.data.mode ?? g.p.lockMode;
    if (!lockModeAllowed(g.p.lockMode, mode)) {
      return { status: 409, body: { reason: "this Plan Room locks the whole document on check-out; a check-out can tighten that, never loosen it" } };
    }
    const r = await deps.store.checkout(g.p.id, a.fileId, { holder: g.claims.identity, since: now(), mode, ...(req.data.note ? { note: req.data.note } : {}) });
    if (!r.ok) {
      if (r.reason === "held") return { status: 409, body: { reason: holderLine(r.checkout), checkout: checkoutView(r.checkout, g.p) } };
      return r.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such file" } };
    }
    await event(g.p.id, g.claims.identity, "check-out", { fileId: a.fileId, mode });
    /* The explanation to people already looking at it; the enforcement is `writeGate`. */
    if (mode === "document") await tellFileRoom(g.p, a.fileId);
    void notifyControl(g.p.id);
    return { status: 200, body: await fileView(r.file, g.p) };
  }

  /**
   * Check in (the holder): new bytes become the next version and the lock is released, in
   * ONE store transaction that re-checks the holder — a lock the host broke a moment ago
   * refuses this rather than being overtaken by it. Identical bytes make no version.
   */
  async function checkin(a: { planroomId: string; fileId: string; claimedSha256: string | null; note: string | null; bytes: Uint8Array; sha256: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "checkIn");
    if (!g.ok) return g.reply;
    const bad = checkBytes(a.bytes, a.sha256, a.claimedSha256);
    if (bad) return bad;
    if (a.note !== null && a.note.length > 2000) return { status: 400, body: { reason: "a note is at most 2000 characters" } };
    const before = await deps.store.getFile(g.p.id, a.fileId);
    const r = await deps.store.checkin(g.p.id, a.fileId, g.claims.identity, { pdfHash: a.sha256, bytes: a.bytes.length, at: now(), ...(a.note ? { note: a.note } : {}) }, a.bytes);
    if (!r.ok) {
      if (r.reason === "not-holder") {
        return r.checkout
          ? { status: 409, body: { reason: `${holderLine(r.checkout)} — only they can check it in`, checkout: checkoutView(r.checkout, g.p) } }
          : { status: 409, body: { reason: "this file is not checked out — check it out first (if you held it, the host may have broken the lock)", checkout: null } };
      }
      return r.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such file" } };
    }
    await event(g.p.id, g.claims.identity, "check-in", { fileId: a.fileId, version: r.version?.version ?? null });
    if (before?.checkout?.mode === "document") await tellFileRoom(g.p, a.fileId);
    void notifyControl(g.p.id);
    return {
      status: 200,
      body: { version: r.version?.version ?? null, unchanged: r.version === null, file: await fileView(r.file, g.p) },
    };
  }

  /** Undo one's OWN check-out: released, nothing published. */
  async function undoCheckout(a: { planroomId: string; fileId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "checkIn");
    if (!g.ok) return g.reply;
    const r = await deps.store.releaseCheckout(g.p.id, a.fileId, g.claims.identity);
    if (!r.ok) {
      if (r.reason === "not-holder") return { status: 409, body: { reason: `${holderLine(r.checkout)} — only they can undo it (the host can break it)`, checkout: checkoutView(r.checkout, g.p) } };
      if (r.reason === "not-held") return { status: 409, body: { reason: "this file is not checked out" } };
      return r.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such file" } };
    }
    await event(g.p.id, g.claims.identity, "undo-check-out", a.fileId);
    if (r.released.mode === "document") await tellFileRoom(g.p, a.fileId);
    void notifyControl(g.p.id);
    return { status: 200, body: { released: true } };
  }

  /**
   * Break someone's check-out (host). ⚠ Two steps, by design: the first call answers 409
   * with the holder and the WARNING; only `{ confirm: true, holder }` breaks it, and only
   * if that is STILL the holder. A lock never silently evaporates (§64.3) — and staleness
   * is reported, never acted on: a fresh lock may be broken too, with the same warning
   * (VERSIONING.md §5, settled; docs/PLANROOM.md Q-P3).
   */
  async function breakCheckout(a: { planroomId: string; fileId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "breakCheckOut");
    if (!g.ok) return g.reply;
    const req = BreakCheckoutRequestSchema.safeParse(a.body ?? {});
    if (!req.success) return { status: 400, body: { reason: "send { confirm?, holder? }" } };
    const f = await deps.store.getFile(g.p.id, a.fileId);
    if (!f) return { status: 404, body: { reason: "no such file" } };
    if (!f.checkout) return { status: 409, body: { reason: "this file is not checked out" } };
    const view = checkoutView(f.checkout, g.p)!;
    const warning = `Breaking this check-out discards ${f.checkout.holder}'s unpublished work on this file: nothing they have not checked in will reach the Plan Room, and their check-in will be refused.`;
    if (!req.data.confirm) return { status: 409, body: { reason: "confirm", checkout: view, warning } };
    if (!req.data.holder) return { status: 400, body: { reason: "name the holder you are breaking — the one the warning showed", checkout: view } };
    const r = await deps.store.releaseCheckout(g.p.id, a.fileId, normaliseIdentity(req.data.holder));
    if (!r.ok) {
      if (r.reason === "not-holder") return { status: 409, body: { reason: `the check-out changed hands: ${holderLine(r.checkout)} — confirm again for this one`, checkout: checkoutView(r.checkout, g.p), warning } };
      if (r.reason === "not-held") return { status: 409, body: { reason: "this file is no longer checked out" } };
      return r.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such file" } };
    }
    await event(g.p.id, g.claims.identity, "break-check-out", { fileId: a.fileId, holder: r.released.holder, since: r.released.since, stale: view.stale });
    if (r.released.mode === "document") await tellFileRoom(g.p, a.fileId);
    void notifyControl(g.p.id);
    return { status: 200, body: { broken: checkoutView(r.released, g.p) } };
  }

  /* ── share links (§64.12, docs/PLANROOM.md §7) ───────────────────────────── */

  /**
   * Mint a share link to ONE version (Manage). ⚠⚠ The token is in THIS reply and nowhere
   * else, ever: the published-link row holds its SHA-256 (a 256-bit random token needs
   * nothing slower). ⚠⚠ A password is scrypt, kept on the Plan Room's share row — never the
   * link row's unsalted SHA-256 (`HUDDLE.md` §A9.3). The pin is written FIRST: a crash
   * between the two writes leaves a version kept too long, never a live link to nothing.
   */
  async function createShare(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "share");
    if (!g.ok) return g.reply;
    if (!deps.links) return { status: 501, body: { reason: "this server keeps no published links" } };
    const req = CreateShareRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "a share is { fileId, version?, expiresAt?, password?, noDownload? }" } };
    const t = now();
    if (req.data.expiresAt !== undefined && req.data.expiresAt <= t) return { status: 400, body: { reason: "that expiry has already passed" } };
    const f = await deps.store.getFile(g.p.id, req.data.fileId);
    if (!f) return { status: 404, body: { reason: "no such file" } };
    const version = req.data.version ?? f.currentVersion;
    const id = `ps-${random(9).toString("hex")}`;
    const pin = await deps.store.putShare({
      linkId: id, planroomId: g.p.id, fileId: f.fileId, version,
      ...(req.data.password ? { passwordHash: await hashSecret(req.data.password) } : {}),
      ...(req.data.expiresAt !== undefined ? { expiresAt: req.data.expiresAt } : {}),
    });
    if (!pin.ok) {
      if (pin.reason === "removed") return { status: 410, body: { reason: "that version's file was removed by retention" } };
      return pin.reason === "gone" ? { status: 410, body: { reason: "deleted" } } : { status: 404, body: { reason: "no such version" } };
    }
    const token = random(32).toString("base64url");
    await deps.links.store.saveLink(PublishedLinkSchema.parse({
      id, workspaceId: deps.links.workspaceId, tokenHash: tokenHash(token), capability: "shareFile",
      targetId: planroomShareTarget(g.p.id, f.fileId, version),
      ...(req.data.expiresAt !== undefined ? { expiresAt: req.data.expiresAt } : {}),
      noDownload: req.data.noDownload ?? false, createdAt: t, createdBy: g.claims.identity,
    }));
    await event(g.p.id, g.claims.identity, "share", { id, fileId: f.fileId, version, noDownload: req.data.noDownload ?? false, password: !!req.data.password, expiresAt: req.data.expiresAt ?? null });
    const path = `/s/${token}`;
    return {
      status: 201,
      body: {
        id, fileId: f.fileId, version, path, ...(deps.publicUrl ? { url: `${deps.publicUrl}${path}` } : {}),
        expiresAt: req.data.expiresAt ?? null, noDownload: req.data.noDownload ?? false, hasPassword: !!req.data.password,
      },
    };
  }

  /** This Plan Room's links — never a token, never a hash. "Who opened it" is a COUNT: a bearer link is whoever holds it. */
  async function listShares(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "share");
    if (!g.ok) return g.reply;
    if (!deps.links) return { status: 200, body: { shares: [] } };
    const prefix = planroomLinkPrefix(g.p.id);
    const links = (await deps.links.store.listLinks(deps.links.workspaceId)).filter((l) => l.capability === "shareFile" && l.targetId.startsWith(prefix));
    const shares = [];
    for (const l of links) {
      const t = parsePlanroomShareTarget(l.targetId);
      const row = await deps.store.getShare(l.id);
      shares.push({
        id: l.id, fileId: t?.fileId ?? null, version: t?.version ?? null, createdAt: l.createdAt, createdBy: l.createdBy,
        expiresAt: l.expiresAt ?? null, noDownload: l.noDownload, hasPassword: !!row?.passwordHash, accessCount: l.accessCount, revokedAt: l.revokedAt ?? null,
      });
    }
    return { status: 200, body: { shares } };
  }

  /** Revoke ONE link of THIS Plan Room. ⚠ The link first, then the pin — the safe order. */
  async function revokeShare(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "share");
    if (!g.ok) return g.reply;
    const req = RevokeShareRequestSchema.safeParse(a.body);
    if (!req.success || !deps.links) return { status: 404, body: { reason: "no such link" } };
    const link = (await deps.links.store.listLinks(deps.links.workspaceId)).find((l) => l.id === req.data.id);
    if (!link || link.capability !== "shareFile" || !link.targetId.startsWith(planroomLinkPrefix(g.p.id))) return { status: 404, body: { reason: "no such link" } };
    const t = now();
    await deps.links.store.revokeLink(link.id, t);
    await deps.store.revokeShare(link.id, t);
    await event(g.p.id, g.claims.identity, "revoke-share", link.id);
    return { status: 200, body: { ok: true } };
  }

  /**
   * What `/s/<token>` serves. ⚠ The order is `linkVerdict`'s: revoked/expired/capability
   * BEFORE the password, so a dead link is never a password oracle. ⚠ Every failure after
   * the verdict — a deleted Plan Room or file, a version whose bytes retention removed, a
   * missing blob — is the SAME `unknown` a never-minted token gets.
   */
  async function resolveShare(token: string, password?: string): Promise<{ ok: true; name: string; bytes: Uint8Array; noDownload: boolean } | { ok: false; reason: LinkRefusal }> {
    if (!deps.links || !token) return { ok: false, reason: "unknown" };
    const t0 = now();
    const link = await deps.links.store.findByTokenHash(tokenHash(token));
    const v = linkVerdict(link, { capability: "shareFile" }, t0);
    if (!v.ok) return v;
    const target = parsePlanroomShareTarget(v.link.targetId);
    const share = await deps.store.getShare(v.link.id);
    if (!target || !share || share.planroomId !== target.planroomId || share.fileId !== target.fileId || share.version !== target.version) return { ok: false, reason: "unknown" };
    const p = await deps.store.getPlanroom(target.planroomId);
    const f = p && p.state === "open" ? await deps.store.getFile(p.id, target.fileId) : null;
    const ver = f ? (await deps.store.listVersions(f.planroomId, f.fileId)).find((x) => x.version === target.version) : undefined;
    if (!f || !ver || ver.removedAt !== undefined) return { ok: false, reason: "unknown" };
    if (share.passwordHash) {
      if (password === undefined) return { ok: false, reason: "password-required" };
      if (!(await secretMatches(password, share.passwordHash))) return { ok: false, reason: "password-wrong" };
    }
    const bytes = await deps.store.getBlob(`pdf/${ver.pdfHash}`);
    if (!bytes) return { ok: false, reason: "unknown" };
    /* ⚠ Counted only on a SUCCESSFUL serve — refusals would make a guessed link look read. */
    await deps.links.store.recordAccess(v.link.id, t0);
    return { ok: true, name: f.name, bytes, noDownload: v.link.noDownload };
  }

  /* ── retention (§64.14, docs/PLANROOM.md §6) ─────────────────────────────── */

  /**
   * One retention pass over every open Plan Room that keeps less than everything. The
   * store decides — pins, count and delete in ONE transaction; this only walks and audits.
   * ⚠ One Plan Room that fails must not keep every other one's old versions forever: each
   * is tried on its own, and a failure is reported and retried next pass.
   */
  async function sweepRetention(signal?: AbortSignal): Promise<{ removed: { planroomId: string; fileId: string; version: number }[]; released: string[]; failed: { planroomId: string; error: string }[] }> {
    const out = { removed: [] as { planroomId: string; fileId: string; version: number }[], released: [] as string[], failed: [] as { planroomId: string; error: string }[] };
    for (const p of await deps.store.listPlanrooms()) {
      if (signal?.aborted) break;
      if (p.state !== "open" || p.retentionDays === null) continue;
      try {
        const t = now();
        const r = await deps.store.applyRetention(p.id, t);
        if (r.removed.length === 0) continue;
        out.removed.push(...r.removed.map((v) => ({ planroomId: p.id, ...v })));
        out.released.push(...r.released);
        await deps.store.appendPlanroomEvent({ planroomId: p.id, at: t, who: "retention", what: "retention", detail: JSON.stringify({ removed: r.removed, released: r.released.length }) });
      } catch (e) {
        out.failed.push({ planroomId: p.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  /**
   * Run `sweepRetention` at boot and hourly. `unref`'d; never rejects; one pass at a time.
   * Returns a stop that WAITS for a pass in flight — a pass against a closed database would
   * otherwise fail half-way (Huddle's sweeper learned this).
   */
  function startRetention(opts: { intervalMs?: number; log?: (line: string) => void } = {}): () => Promise<void> {
    const log = opts.log ?? ((line: string) => console.error(line));
    const stop = new AbortController();
    let running: Promise<void> | null = null;
    const tick = (): void => {
      if (running || stop.signal.aborted) return;
      running = sweepRetention(stop.signal)
        .then((r) => {
          if (r.removed.length) log(`[planrooms] retention removed ${r.removed.length} old version(s), released ${r.released.length} blob(s)`);
          for (const f of r.failed) log(`[planrooms] retention could not sweep ${f.planroomId}: ${f.error}`);
        })
        .catch((e) => log(`[planrooms] retention pass failed: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => { running = null; });
    };
    const timer = setInterval(tick, opts.intervalMs ?? 60 * 60_000);
    timer.unref();
    tick();
    return async () => {
      stop.abort();
      clearInterval(timer);
      await running;
    };
  }

  /* ── the Huddle seam (§64.4, docs/PLANROOM.md §9 step 8) ─────────────────── */

  /**
   * Start a Huddle over chosen VERSIONS (Manage) — no re-upload: each Huddle document names
   * the version's content-addressed blob. ⚠⚠ Needs Plan Room Manage AND the right to create
   * a Huddle on this server (a host code — shared, or a personal one the admin issued) — the
   * second is the server owner's answer to "who may start reviews here", and a Plan Room
   * role is not it. ⚠ Never the admin token: this call's bearer is the Plan Room ticket.
   * ⚠ Each version is recorded as REVIEWED before it is added (a review pins it against
   * retention), so the Huddle can always say which version it is reviewing (§64.4), and a
   * finished round can come back to exactly that version.
   */
  async function startHuddle(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "startHuddle");
    if (!g.ok) return g.reply;
    if (!deps.huddles) return { status: 501, body: { reason: "this server cannot start Huddles" } };
    const req = StartHuddleRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "send { title, files: [{ fileId, version? }], hostCode?, … }", issues: req.error.issues.map((i) => i.path.join(".")) } };
    /* Everything checked BEFORE a Huddle exists, so a bad list creates nothing. */
    const picked: { file: PlanroomFileRecord; version: number; pdfHash: string; bytes: number }[] = [];
    for (const want of req.data.files) {
      const f = await deps.store.getFile(g.p.id, want.fileId);
      if (!f) return { status: 404, body: { reason: `no such file: ${want.fileId}` } };
      const n = want.version ?? f.currentVersion;
      const v = (await deps.store.listVersions(g.p.id, f.fileId)).find((x) => x.version === n);
      if (!v) return { status: 404, body: { reason: `${f.name} has no version ${n}` } };
      if (v.removedAt !== undefined) return { status: 410, body: { reason: `${f.name} v${n} was removed by retention` } };
      picked.push({ file: f, version: n, pdfHash: v.pdfHash, bytes: v.bytes });
    }
    const { files: _files, ...huddleReq } = req.data;
    const created = await deps.huddles.create({ ...huddleReq, identity: g.claims.identity }, { admin: false });
    if (created.status !== 201) return created;
    const h = created.body as { huddleId: string; code: string; hostKey: string; state: string; round: number };
    const documents: { docId: string; fileId: string; version: number; name: string }[] = [];
    const failed: { fileId: string; version: number; reason: string }[] = [];
    for (const pick of picked) {
      const docId = `${pick.file.fileId}-v${pick.version}`;
      const name = versionedName(pick.file.name, pick.version);
      const t = now();
      const pin = await deps.store.putReview({ planroomId: g.p.id, fileId: pick.file.fileId, version: pick.version, huddleId: h.huddleId, docId, at: t, by: g.claims.identity });
      const bytes = pin.ok ? await deps.store.getBlob(`pdf/${pick.pdfHash}`) : null;
      if (!pin.ok || !bytes) { failed.push({ fileId: pick.file.fileId, version: pick.version, reason: pin.ok ? "the version's file is missing" : pin.reason }); continue; }
      const added = await deps.store.addHuddleDocument({ huddleId: h.huddleId, docId, name, pdfHash: pick.pdfHash, bytes: pick.bytes, status: "open", addedBy: g.claims.identity, addedAt: t }, bytes);
      if (!added.ok) { failed.push({ fileId: pick.file.fileId, version: pick.version, reason: added.reason }); continue; }
      await deps.store.appendHuddleEvent({ huddleId: h.huddleId, at: t, who: g.claims.identity, what: "add-document", detail: JSON.stringify({ docId, from: `${g.p.id}/${pick.file.fileId}@${pick.version}` }) });
      documents.push({ docId, fileId: pick.file.fileId, version: pick.version, name });
    }
    await event(g.p.id, g.claims.identity, "start-huddle", { huddleId: h.huddleId, documents: documents.map((d) => `${d.fileId}@${d.version}`) });
    return { status: 201, body: { ...h, documents, ...(failed.length ? { failed } : {}) } };
  }

  /**
   * A finished Huddle round's markups come back as a MARKUP SET on each version it reviewed
   * (§64.4) — ⚠⚠ and NOT as a new version: the drawing did not change; a review is comments
   * about it. Idempotent per (Huddle, round, document), so the finish hook and a manual
   * retry can both run. Returns the sets it created.
   */
  async function attachFinished(huddleId: string): Promise<{ planroomId: string; setId: string; fileId: string; version: number }[]> {
    const reviews = await deps.store.listReviewsOfHuddle(huddleId);
    if (reviews.length === 0) return [];
    const h = await deps.store.getHuddle(huddleId);
    if (!h || h.state === "purged") return [];
    const rounds = (await deps.store.listHuddleRounds(huddleId)).filter((r) => r.finishedAt !== undefined && (h.state === "finished" || r.round < h.round));
    const out: { planroomId: string; setId: string; fileId: string; version: number }[] = [];
    for (const r of rounds) {
      for (const rv of reviews) {
        const json = await deps.store.getBlob(roundSnapshotKey(huddleId, r.round, rv.docId));
        if (!json) continue;
        const markups = countMarkups(json);
        const res = await deps.store.addMarkupSet({
          id: `ms-${b32(random, 12)}`, planroomId: rv.planroomId, fileId: rv.fileId, version: rv.version,
          name: `Huddle: ${h.title}, Round ${r.round} — ${markups} markup${markups === 1 ? "" : "s"}`,
          huddleId, round: r.round, docId: rv.docId, markups, at: now(),
        }, json);
        if (res.ok && res.created) {
          out.push({ planroomId: rv.planroomId, setId: res.set.id, fileId: rv.fileId, version: rv.version });
          await event(rv.planroomId, "server", "markup-set", { id: res.set.id, fileId: rv.fileId, version: rv.version, huddleId, round: r.round, markups });
        }
      }
    }
    return out;
  }

  /** Attach again, by hand — every Huddle this Plan Room reviewed (Manage). Idempotent. */
  async function reattach(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "startHuddle");
    if (!g.ok) return g.reply;
    const huddles = [...new Set((await deps.store.listReviews(g.p.id)).map((r) => r.huddleId))];
    const attached = [];
    for (const id of huddles) attached.push(...(await attachFinished(id)).filter((x) => x.planroomId === g.p.id));
    return { status: 200, body: { attached } };
  }

  /** A markup set's JSON, verbatim (view) — the round's frozen snapshot of that document. */
  async function getMarkupSet(a: { planroomId: string; setId: string; authorization?: string }): Promise<{ status: number; body: unknown; json?: Uint8Array }> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    const m = (await deps.store.listMarkupSets(g.p.id)).find((x) => x.id === a.setId);
    if (!m) return { status: 404, body: { reason: "no such markup set" } };
    const json = await deps.store.getBlob(`planroom/${g.p.id}/markupsets/${m.id}.json`);
    if (!json) return { status: 500, body: { reason: "the markup set's file is missing on the server" } };
    return { status: 200, body: null, json };
  }

  /** Remove a markup set from the Plan Room (Manage). ⚠ The Huddle's own archive is untouched. */
  async function removeMarkupSet(a: { planroomId: string; setId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "removeMarkupSet");
    if (!g.ok) return g.reply;
    if (!(await deps.store.deleteMarkupSet(g.p.id, a.setId))) return { status: 404, body: { reason: "no such markup set" } };
    await event(g.p.id, g.claims.identity, "remove-markup-set", a.setId);
    return { status: 200, body: { ok: true } };
  }

  /* ── people ──────────────────────────────────────────────────────────────── */

  async function listInvites(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "invite");
    if (!g.ok) return g.reply;
    const invites = (await deps.store.listPlanroomInvites(g.p.id)).map((i) => ({ email: i.email, role: i.role, invitedAt: i.invitedAt, verified: false }));
    return { status: 200, body: { mode: g.p.mode, openRole: g.p.openRole, invites } };
  }

  async function sendInviteMail(p: PlanroomRecord, to: string, built: Built): Promise<{ sent: boolean; reason?: string; text: string }> {
    if (!built.ok) return { sent: false, reason: built.error, text: "" };
    const invites = await deps.store.listPlanroomInvites(p.id);
    const permit = mayMail(to, "invite", { invites, verifiedAttendees: [], hostEmail: isMailbox(p.host) ? p.host : null });
    if (!permit.ok) return { sent: false, reason: permit.message, text: built.mail.text };
    if (!deps.mailer?.enabled) return { sent: false, reason: "email is not set up on this server", text: built.mail.text };
    const result = await deps.mailer.send({ permit: permit.permit, mail: built.mail });
    await deps.store.appendPlanroomEvent({ planroomId: p.id, at: now(), who: "server", ...mailEvent("invite", to, result) });
    return result.ok ? { sent: true, text: built.mail.text } : { sent: false, reason: result.error, text: built.mail.text };
  }

  /**
   * Add someone, or change their role. ⚠ Granting Manage, or changing or removing someone
   * who HAS Manage, is the host's alone — Manage cannot mint more Manage, nor strip a peer.
   * When `code` is given, verifies it against `codeHash` and sends (or returns) invite mail.
   */
  async function putInvite(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "invite");
    if (!g.ok) return g.reply;
    const req = PlanroomInviteRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "an invite is { email, role: view | markup | manage, code? }" } };
    if (req.data.code !== undefined && !(await secretMatches(normaliseCode(req.data.code), g.p.codeHash))) {
      return { status: 400, body: { reason: "code does not match this Plan Room" } };
    }
    const email = normaliseIdentity(req.data.email);
    const prior = (await deps.store.listPlanroomInvites(g.p.id)).find((i) => i.email === email);
    if ((req.data.role === "manage" || prior?.role === "manage") && !mayTakePlanroom(g.claims.role, "grantManage")) {
      return { status: 403, body: { reason: "only the host can grant Manage or change someone who has it" } };
    }
    await deps.store.putPlanroomInvite({ planroomId: g.p.id, email, role: req.data.role, invitedAt: now() });
    await event(g.p.id, g.claims.identity, "invite", { email, role: req.data.role });
    await dropThoseWithoutRole(g.p);
    if (req.data.code !== undefined) {
      const mail = await sendInviteMail(
        g.p,
        email,
        buildPlanroomInvite({
          title: g.p.title,
          hostName: g.p.host,
          code: req.data.code,
          role: req.data.role,
          hasPassword: g.p.passwordHash !== undefined,
          publicUrl: deps.publicUrl ?? null,
        }),
      );
      return { status: 200, body: { email, role: req.data.role, mail } };
    }
    return { status: 200, body: { email, role: req.data.role, mailed: false } };
  }

  async function removeInvite(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "invite");
    if (!g.ok) return g.reply;
    const req = PlanroomInviteRemoveSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "send { email }" } };
    const email = normaliseIdentity(req.data.email);
    const prior = (await deps.store.listPlanroomInvites(g.p.id)).find((i) => i.email === email);
    if (!prior) return { status: 404, body: { reason: "not on the list" } };
    if (prior.role === "manage" && !mayTakePlanroom(g.claims.role, "grantManage")) return { status: 403, body: { reason: "only the host can remove someone who has Manage" } };
    await deps.store.removePlanroomInvite(g.p.id, email);
    await event(g.p.id, g.claims.identity, "uninvite", email);
    const disconnected = await dropThoseWithoutRole(g.p);
    return { status: 200, body: { removed: email, disconnected } };
  }

  /**
   * Invite ↔ open. ⚠ Unlike Huddle there is no 409 preview: a Plan Room has no live roster
   * to show (§5.2). Whoever loses their role is dropped from every room at once, and the
   * reply names them.
   */
  async function setMode(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "setMode");
    if (!g.ok) return g.reply;
    const req = PlanroomModeRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "send { mode: invite | open, openRole? }" } };
    const next: PlanroomRecord = { ...g.p, mode: req.data.mode, openRole: req.data.openRole ?? g.p.openRole, updatedAt: now() };
    await deps.store.updatePlanroom(next);
    await event(g.p.id, g.claims.identity, "mode", req.data);
    const disconnected = await dropThoseWithoutRole(next);
    void notifyControl(g.p.id);
    return { status: 200, body: { mode: next.mode, openRole: next.openRole, disconnected } };
  }

  /** Kick every live connection whose person no longer has a role here. Returns who. */
  async function dropThoseWithoutRole(p: PlanroomRecord): Promise<string[]> {
    const out = new Set<string>();
    for (const [room, subs] of roomSubs) {
      if (!isRoomOfPlanroom(room, p.id)) continue;
      for (const sub of [...subs]) {
        if (await currentRole(p, sub.identity, sub.role === "host")) continue;
        deps.rooms?.kick(room, sub.clientId);
        out.add(sub.identity);
      }
    }
    return [...out].sort();
  }

  /** The host's settings — lock default, retention, stale threshold, title, password. */
  async function settings(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "settings");
    if (!g.ok) return g.reply;
    const req = PlanroomSettingsRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "not a settings change", issues: req.error.issues.map((i) => i.path.join(".")) } };
    const s = req.data;
    const { passwordHash: oldPw, ...rest } = g.p;
    const passwordHash = s.password === undefined ? oldPw : s.password === null ? undefined : await hashSecret(s.password);
    const next: PlanroomRecord = {
      ...rest, ...(passwordHash ? { passwordHash } : {}),
      ...(s.title !== undefined ? { title: s.title } : {}),
      ...(s.lockMode !== undefined ? { lockMode: s.lockMode } : {}),
      ...(s.retentionDays !== undefined ? { retentionDays: s.retentionDays } : {}),
      ...(s.staleDays !== undefined ? { staleDays: s.staleDays } : {}),
      updatedAt: now(),
    };
    await deps.store.updatePlanroom(next);
    /* ⚠ Never the password, not even its presence in the detail beyond a flag. */
    await event(g.p.id, g.claims.identity, "settings", { ...s, ...(s.password !== undefined ? { password: s.password === null ? "removed" : "changed" } : {}) });
    void notifyControl(g.p.id);
    return { status: 200, body: { title: next.title, lockMode: next.lockMode, retentionDays: next.retentionDays, staleDays: next.staleDays, hasPassword: !!next.passwordHash } };
  }

  /** The audit (Manage and the host). */
  async function events(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "readEvents");
    if (!g.ok) return g.reply;
    return { status: 200, body: { events: (await deps.store.listPlanroomEvents(g.p.id)).map(({ planroomId: _p, ...e }) => e) } };
  }

  /** Delete the whole Plan Room (host): a tombstone stays, so a correct code answers `deleted`. */
  async function remove(a: { planroomId: string; authorization?: string }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "delete");
    if (!g.ok) return g.reply;
    const released = await deps.store.deletePlanroom(g.p.id, now(), g.claims.identity);
    if (released === null) return { status: 410, body: { reason: "deleted" } };
    deps.rooms?.discardWhere((id) => isRoomOfPlanroom(id, g.p.id), "this Plan Room was deleted", "unauthorized");
    for (const room of [...roomSubs.keys()]) if (isRoomOfPlanroom(room, g.p.id)) roomSubs.delete(room);
    return { status: 200, body: { deleted: true, released: released.length } };
  }

  /* ── rooms ───────────────────────────────────────────────────────────────── */

  /**
   * The authorizer's Plan Room branch. ⚠⚠ Returns null ONLY when the room is not a Plan
   * Room's — the caller then falls through to Huddle and the join code. For every room
   * that claims a `pr-` id it returns a verdict, so the server code can never open one.
   */
  async function admitToRoom(token: string | undefined, room: string): Promise<null | { ok: true; role: WireRole; identity: string; context: PlanroomContext } | { ok: false; message: string }> {
    const planroomId = planroomIdOfRoom(room);
    if (!planroomId) return null;
    if (!isWellFormedPlanroomRoom(room)) return { ok: false, message: "not a room this Plan Room can have" };
    const t = checkPlanroomTicket(deps.secret, token ?? "", now());
    if (!t.ok) return { ok: false, message: t.reason };
    if (t.claims.planroomId !== planroomId) return { ok: false, message: "this ticket is for a different Plan Room" };
    const p = await deps.store.getPlanroom(planroomId);
    if (!p || p.state === "deleted") return { ok: false, message: "this Plan Room no longer exists" };
    const role = await currentRole(p, t.claims.identity, t.claims.role === "host");
    if (!role) return { ok: false, message: "you are no longer in this Plan Room" };
    const r = parseRoomId(room);
    /* ⚠ A file room must be a FILE OF THIS PLAN ROOM — never a phantom room nobody can see. */
    if (r?.scope === "doc" && !(await deps.store.getFile(planroomId, r.docId!))) return { ok: false, message: "there is no such file in this Plan Room" };
    return { ok: true, role: wireRoleOf(role), identity: t.claims.identity, context: { kind: "planroom", planroomId, room, identity: t.claims.identity, role } };
  }

  const roomSubs = new Map<string, Set<Sub>>();
  let closing = false;

  async function buildControlFrame(planroomId: string): Promise<PlanroomStateFrame | null> {
    const p = await deps.store.getPlanroom(planroomId);
    if (!p || p.state === "deleted") return null;
    const folders = await deps.store.listFolders(planroomId);
    const files = (await deps.store.listFiles(planroomId)).map((f) => ({
      fileId: f.fileId,
      folder: f.folder,
      name: f.name,
      currentVersion: f.currentVersion,
      ...(f.checkout ? { checkout: f.checkout } : {}),
    }));
    return {
      t: "planroomState",
      planroomId: p.id,
      title: p.title,
      state: p.state,
      mode: p.mode,
      lockMode: p.lockMode,
      folders,
      files,
      updatedAt: p.updatedAt,
    };
  }

  async function notifyControl(planroomId: string): Promise<void> {
    try {
      const subs = roomSubs.get(planroomControlRoom(planroomId));
      if (!subs || subs.size === 0 || closing) return;
      const frame = await buildControlFrame(planroomId);
      if (!frame || closing) return;
      for (const sub of subs) sub.send(frame);
    } catch (e) {
      if (!closing) console.error(`[planrooms] could not push planroomState: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function onJoin(room: string, peer: { clientId: string; send(msg: ServerMsg): void }, context: unknown): (() => void) | void {
    if (!isPlanroomContext(context)) return;
    const sub: Sub = { send: (m) => peer.send(m), identity: context.identity, role: context.role, clientId: peer.clientId, room };
    const set = roomSubs.get(room) ?? new Set<Sub>();
    set.add(sub);
    roomSubs.set(room, set);
    if (parseRoomId(room)?.scope === "project") {
      void tellControlJoiner(context.planroomId, sub);
    } else {
      void tellJoiner(context.planroomId, room, sub);
    }
    return () => {
      set.delete(sub);
      if (set.size === 0 && roomSubs.get(room) === set) roomSubs.delete(room);
    };
  }

  async function tellControlJoiner(planroomId: string, sub: Sub): Promise<void> {
    try {
      if (closing) return;
      const frame = await buildControlFrame(planroomId);
      if (frame && !closing) sub.send(frame);
    } catch (e) {
      if (!closing) console.error(`[planrooms] could not tell control joiner its state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** A joiner of a file room is told at once if, for THEM, it is read-only. Never rejects. */
  async function tellJoiner(planroomId: string, room: string, sub: Sub): Promise<void> {
    try {
      const r = parseRoomId(room);
      if (closing || r?.scope !== "doc") return;
      const p = await deps.store.getPlanroom(planroomId);
      const f = await deps.store.getFile(planroomId, r.docId!);
      if (!p || !f) return;
      const role = await currentRole(p, sub.identity, sub.role === "host");
      if (role && role !== "view" && !mayWriteMarkups(role, sub.identity, f.checkout)) sub.send({ t: "roomState", readOnly: true, reason: "locked" });
    } catch (e) {
      if (!closing) console.error(`[planrooms] could not tell a joiner its room state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * May this op land RIGHT NOW? ws-host asks on every batch, with the connection's context.
   * ⚠⚠ The ENFORCEMENT of a whole-document lock is here — the `roomState` frame is only the
   * explanation. The refusal names the holder (§64.3).
   */
  async function writeGate(room: string, kind: string = "op", context?: unknown): Promise<{ code: ErrorCode; message: string } | null> {
    const planroomId = planroomIdOfRoom(room);
    if (!planroomId) return null;
    const r = parseRoomId(room);
    if (r?.scope === "project") {
      if (kind !== "chatSend") return { code: "unauthorized", message: "a Plan Room's control room carries no markups" };
      const p = await deps.store.getPlanroom(planroomId);
      if (!p || p.state === "deleted") return { code: "unauthorized", message: "this Plan Room was deleted" };
      if (!isPlanroomContext(context)) return { code: "unauthorized", message: "not admitted to this Plan Room" };
      const role = await currentRole(p, context.identity, context.role === "host");
      if (!role) return { code: "unauthorized", message: "you are no longer in this Plan Room" };
      return null;
    }
    if (r?.scope !== "doc") return { code: "unauthorized", message: "a Plan Room's control room carries no markups" };
    /* ⚠ A file room is a MARKUP room: sheet rows, comments and Draft geometry have no place in it. */
    if (kind !== "op") return { code: "unauthorized", message: "a Plan Room file room carries markups only" };
    const p = await deps.store.getPlanroom(planroomId);
    if (!p || p.state === "deleted") return { code: "unauthorized", message: "this Plan Room was deleted" };
    const f = await deps.store.getFile(planroomId, r.docId!);
    if (!f) return { code: "unauthorized", message: "this file was deleted from the Plan Room" };
    if (!isPlanroomContext(context)) return { code: "unauthorized", message: "not admitted to this Plan Room" };
    const role = await currentRole(p, context.identity, context.role === "host");
    if (!role) return { code: "unauthorized", message: "you are no longer in this Plan Room" };
    if (role === "view") return { code: "unauthorized", message: "your role in this Plan Room is View" };
    if (!mayWriteMarkups(role, context.identity, f.checkout)) {
      return { code: "document_locked", message: `${holderLine(f.checkout!)} — only they can change its markups` };
    }
    return null;
  }

  /** Tell each connected non-holder of a file room whether it is now read-only for them. */
  async function tellFileRoom(p: PlanroomRecord, fileId: string): Promise<void> {
    try {
      const room = planroomFileRoom(p.id, fileId);
      const f = await deps.store.getFile(p.id, fileId);
      if (!f || closing) return;
      for (const sub of roomSubs.get(room) ?? []) {
        const role = await currentRole(p, sub.identity, sub.role === "host");
        if (!role || role === "view") continue;
        const readOnly = !mayWriteMarkups(role, sub.identity, f.checkout);
        sub.send(readOnly ? { t: "roomState", readOnly: true, reason: "locked" } : { t: "roomState", readOnly: false });
      }
    } catch (e) {
      if (!closing) console.error(`[planrooms] could not push a room state: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  function shutdown(): void {
    closing = true;
    roomSubs.clear();
  }

  /* ── admin ───────────────────────────────────────────────────────────────── */

  async function adminList(): Promise<Reply> {
    const planrooms = (await deps.store.listPlanrooms()).map((p) => ({
      planroomId: p.id, title: p.title, host: p.host, state: p.state, mode: p.mode, lockMode: p.lockMode, createdAt: p.createdAt,
      ...(p.deletedAt !== undefined ? { deletedAt: p.deletedAt } : {}),
    }));
    return { status: 200, body: { planrooms, storedAt } };
  }

  /** A NEW host key for a Plan Room whose host lost theirs. Returned ONCE. */
  async function adminRekey(planroomId: string): Promise<Reply> {
    const p = await deps.store.getPlanroom(planroomId);
    if (!p) return { status: 404, body: { reason: "no such Plan Room" } };
    if (p.state === "deleted") return { status: 410, body: { reason: "deleted" } };
    const hostKey = random(32).toString("base64url");
    await deps.store.updatePlanroom({ ...p, hostKeyHash: await hashSecret(hostKey), updatedAt: now() });
    await event(p.id, "admin", "rekey");
    return { status: 200, body: { planroomId: p.id, hostKey } };
  }

  /**
   * Admin: delete a whole Plan Room for everyone — the host's `remove`, without the host
   * key. ⚠ The SAME `deletePlanroom`: a tombstone stays, so a correct code answers
   * `deleted`, and the one surviving event names the admin.
   */
  async function adminRemove(planroomId: string): Promise<Reply> {
    const p = await deps.store.getPlanroom(planroomId);
    if (!p) return { status: 404, body: { reason: "no such Plan Room" } };
    if (p.state === "deleted") return { status: 410, body: { reason: "deleted" } };
    const released = await deps.store.deletePlanroom(p.id, now(), "admin");
    if (released === null) return { status: 410, body: { reason: "deleted" } };
    deps.rooms?.discardWhere((id) => isRoomOfPlanroom(id, p.id), "this Plan Room was deleted by the server's administrator", "unauthorized");
    for (const room of [...roomSubs.keys()]) if (isRoomOfPlanroom(room, p.id)) roomSubs.delete(room);
    return { status: 200, body: { planroomId: p.id, deleted: true, released: released.length } };
  }

  /** List Plan Room control-room chat messages. */
  async function listChat(a: { planroomId: string; authorization?: string; before?: number; limit?: number }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    if (!hasChatStore(deps.store)) return { status: 200, body: { messages: [], hasMore: false } };
    const page = await deps.store.listChatMessages(planroomControlRoom(g.p.id), { before: a.before, limit: a.limit });
    return { status: 200, body: page };
  }

  /** Post a chat message to an open Plan Room and fan it out to live control-room peers. */
  async function postChat(a: { planroomId: string; authorization?: string; body: unknown }): Promise<Reply> {
    const g = await asRole(a.authorization, a.planroomId, "open");
    if (!g.ok) return g.reply;
    const req = HuddleChatPostRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "message body must be 1–4000 characters" } };
    const controlRoom = planroomControlRoom(g.p.id);
    const msg: ChatMessage = {
      id: req.data.id ?? random(12).toString("hex"),
      room: controlRoom,
      sender: g.claims.identity,
      senderName: g.claims.identity,
      body: req.data.body,
      at: now(),
      ...(req.data.replyTo !== undefined ? { replyTo: req.data.replyTo } : {}),
      ...(req.data.docId !== undefined ? { docId: req.data.docId } : {}),
      ...(req.data.page !== undefined ? { page: req.data.page } : {}),
    };
    if (hasChatStore(deps.store)) {
      await deps.store.appendChatMessage(msg);
    }
    for (const sub of roomSubs.get(controlRoom) ?? []) {
      sub.send({ t: "chatMessage", message: msg });
    }
    return { status: 201, body: { message: msg } };
  }

  return {
    create, join, summary, getPdf, versions, folderOp, addFile, patchFile, deleteFile,
    checkout, checkin, undoCheckout, breakCheckout,
    createShare, listShares, revokeShare, resolveShare, sweepRetention, startRetention,
    startHuddle, attachFinished, reattach, getMarkupSet, removeMarkupSet,
    listInvites, putInvite, removeInvite, setMode, settings, events, remove,
    listChat, postChat,
    admitToRoom, onJoin, writeGate, shutdown, adminList, adminRekey, adminRemove,
  };
}

export type PlanroomService = ReturnType<typeof createPlanroomService>;

/** "A-201.pdf" at v3 → "A-201 (v3).pdf" — so every sheet of the Huddle says which version it reviews. */
export function versionedName(name: string, version: number): string {
  const m = /^(.*?)(\.pdf)$/i.exec(name);
  return m ? `${m[1]} (v${version})${m[2]}` : `${name} (v${version})`;
}

/** How many markups a round's snapshot holds — every document's list, summed. Lenient: 0 if unreadable. */
function countMarkups(json: Uint8Array): number {
  try {
    const snap = JSON.parse(Buffer.from(json).toString("utf8")) as { markups?: Record<string, unknown> };
    return Object.values(snap.markups ?? {}).reduce((n: number, list) => n + (Array.isArray(list) ? list.length : 0), 0);
  } catch {
    return 0;
  }
}
