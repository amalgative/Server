import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CreateDraftDrawingRequestSchema,
  CreateDraftSpaceRequestSchema,
  DraftCheckpointSchema,
  DraftSpaceInviteRemoveSchema,
  DraftSpaceInviteRequestSchema,
  JoinDraftSpaceRequestSchema,
  PutDraftCheckpointRequestSchema,
  draftSpaceDrawingRoom,
  draftSpaceIdOfRoom,
  isWellFormedDraftSpaceRoom,
  mayTakeDraftSpace,
  parseRoomId,
  type DraftSpaceRole,
  type ErrorCode,
  type WireRole,
} from "@amalgative/protocol";
import type { DraftSpaceRecord, SqliteStore } from "@amalgative/storage";
import { hashSecret, newCode, normaliseCode, normaliseIdentity, secretMatches } from "./huddles.ts";

export const DRAFT_SPACE_TICKET_TTL_MS = 10 * 60_000;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function b32(random: (n: number) => Buffer, n: number): string {
  const bytes = random(n);
  let s = "";
  for (let i = 0; i < n; i++) s += BASE32[bytes[i]! % 32];
  return s;
}
export const newDraftSpaceId = (random: (n: number) => Buffer = randomBytes): string => `dr-${b32(random, 16)}`;
export const newDraftDrawingId = (random: (n: number) => Buffer = randomBytes): string => `dwg-${b32(random, 12)}`;
export const newDraftAssetId = (random: (n: number) => Buffer = randomBytes): string => `ast-${b32(random, 12)}`;

export interface DraftSpaceTicketClaims {
  kind: "draft-space";
  v: 1;
  spaceId: string;
  identity: string;
  role: DraftSpaceRole;
  exp: number;
}

const ticketKey = (secret: string): string =>
  createHmac("sha256", secret).update("draft-space-ticket-key/v1").digest("hex");

function signTicket(key: string, claims: DraftSpaceTicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  return `${body}.${createHmac("sha256", key).update(body).digest().toString("base64url")}`;
}

function checkDraftSpaceTicket(
  secret: string,
  token: string,
  now: number,
): { ok: true; claims: DraftSpaceTicketClaims } | { ok: false; reason: string } {
  const dot = token.indexOf(".");
  if (dot < 1) return { ok: false, reason: "no Draft Space ticket" };
  const bodyB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const want = createHmac("sha256", ticketKey(secret)).update(bodyB64).digest();
  let got: Buffer;
  try {
    got = Buffer.from(sigB64, "base64url");
  } catch {
    return { ok: false, reason: "bad Draft Space ticket" };
  }
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return { ok: false, reason: "bad Draft Space ticket" };
  }
  let claims: DraftSpaceTicketClaims;
  try {
    claims = JSON.parse(Buffer.from(bodyB64, "base64url").toString("utf8")) as DraftSpaceTicketClaims;
  } catch {
    return { ok: false, reason: "bad Draft Space ticket" };
  }
  if (claims.kind !== "draft-space" || claims.v !== 1 || !claims.spaceId || !claims.identity) {
    return { ok: false, reason: "bad Draft Space ticket" };
  }
  if (now >= claims.exp) return { ok: false, reason: "Draft Space ticket expired — join again" };
  return { ok: true, claims };
}

export interface DraftSpaceServiceDeps {
  store: SqliteStore;
  secret: string;
  hostCode: string;
  now?: () => number;
  random?: (n: number) => Buffer;
  rooms?: {
    discardWhere(pred: (roomId: string) => boolean, message: string, code?: ErrorCode): string[];
    kick(roomId: string, clientId: string): boolean;
  };
  /** Optional vouched `ams_...` session verifier so Mail/clients can upload using session tokens. */
  resolveSession?: (rawToken: string) => { identity: string } | null;
}

export type DraftSpaceReply = { status: number; body: unknown };

const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_ASSET_NAME_RE = /^[^/\\]{1,200}$/;
const SAFE_CT_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function wireRoleForDraft(role: DraftSpaceRole): WireRole {
  return role === "view" ? "viewer" : "editor";
}

export function createDraftSpaceService(deps: DraftSpaceServiceDeps) {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const lookupOf = (code: string) =>
    createHmac("sha256", deps.secret).update(`draft-space-code:${normaliseCode(code)}`).digest("hex");
  const dummyHash = hashSecret(randomBytes(16).toString("hex"));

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

  function currentRole(s: DraftSpaceRecord, identity: string, asHost: boolean): DraftSpaceRole | null {
    if (s.state !== "open") return null;
    if (asHost) return "host";
    const inv = deps.store.listDraftSpaceInvites(s.id).find((i) => i.email === normaliseIdentity(identity));
    if (inv) return inv.role;
    if (s.mode === "open") return s.openRole;
    return null;
  }

  async function asRole(
    authorization: string | undefined,
    spaceId: string,
    action: string,
  ): Promise<
    | { ok: true; claims: DraftSpaceTicketClaims & { role: DraftSpaceRole }; space: DraftSpaceRecord }
    | { ok: false; reply: DraftSpaceReply }
  > {
    const raw = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (raw.startsWith("ams_") && deps.resolveSession) {
      const sess = deps.resolveSession(raw);
      if (!sess) return { ok: false, reply: { status: 401, body: { reason: "invalid session" } } };
      const space = deps.store.getDraftSpace(spaceId);
      if (!space) return { ok: false, reply: { status: 404, body: { reason: "no such Draft Space" } } };
      if (space.state === "deleted") {
        return { ok: false, reply: { status: 410, body: { reason: "deleted", deletedAt: space.deletedAt ?? null } } };
      }
      const id = normaliseIdentity(sess.identity);
      const role = currentRole(space, id, id === space.host);
      if (!role) return { ok: false, reply: { status: 403, body: { reason: "you are not in this Draft Space" } } };
      if (!mayTakeDraftSpace(role, action)) {
        return { ok: false, reply: { status: 403, body: { reason: `your role (${role}) cannot do that` } } };
      }
      return {
        ok: true,
        claims: { kind: "draft-space", v: 1, spaceId: space.id, identity: id, role, exp: now() + 60_000 },
        space,
      };
    }
    const parsed = checkDraftSpaceTicket(deps.secret, raw, now());
    if (!parsed.ok) return { ok: false, reply: { status: 401, body: { reason: parsed.reason } } };
    if (parsed.claims.spaceId !== spaceId) {
      return { ok: false, reply: { status: 403, body: { reason: "ticket is for a different Draft Space" } } };
    }
    const space = deps.store.getDraftSpace(spaceId);
    if (!space) return { ok: false, reply: { status: 404, body: { reason: "no such Draft Space" } } };
    if (space.state === "deleted") {
      return { ok: false, reply: { status: 410, body: { reason: "deleted", deletedAt: space.deletedAt ?? null } } };
    }
    const role = currentRole(space, parsed.claims.identity, parsed.claims.role === "host");
    if (!role) return { ok: false, reply: { status: 403, body: { reason: "you are no longer in this Draft Space" } } };
    if (!mayTakeDraftSpace(role, action)) {
      return { ok: false, reply: { status: 403, body: { reason: `your role (${role}) cannot do that` } } };
    }
    return { ok: true, claims: { ...parsed.claims, role }, space };
  }

  async function create(raw: unknown, opts: { admin: boolean }): Promise<DraftSpaceReply> {
    const parsed = CreateDraftSpaceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return { status: 400, body: { reason: "bad request", issues: parsed.error.issues.map((i) => i.path.join(".")) } };
    }
    const req = parsed.data;
    if (!(await mayCreate(req.identity, req.hostCode, opts.admin))) {
      return { status: 403, body: { reason: "not-a-host" } };
    }
    const t = now();
    const code = newCode(random);
    const hostKey = random(32).toString("base64url");
    const rec: DraftSpaceRecord = {
      id: newDraftSpaceId(random),
      title: req.title,
      host: normaliseIdentity(req.identity),
      hostKeyHash: await hashSecret(hostKey),
      mode: req.mode,
      openRole: req.openRole,
      codeHash: await hashSecret(normaliseCode(code)),
      codeLookup: lookupOf(code),
      ...(req.password ? { passwordHash: await hashSecret(req.password) } : {}),
      state: "open",
      createdAt: t,
      updatedAt: t,
    };
    deps.store.createDraftSpace(rec);
    return { status: 201, body: { spaceId: rec.id, code, hostKey } };
  }

  async function join(raw: unknown): Promise<DraftSpaceReply> {
    const parsed = JoinDraftSpaceRequestSchema.safeParse(raw);
    if (!parsed.success) return { status: 400, body: { reason: "bad request" } };
    const req = parsed.data;
    const space = deps.store.findDraftSpaceByCodeLookup(lookupOf(req.code));
    if (!space) {
      await secretMatches("x", await dummyHash);
      return { status: 401, body: { reason: "bad-code" } };
    }
    if (!(await secretMatches(normaliseCode(req.code), space.codeHash))) {
      return { status: 401, body: { reason: "bad-code" } };
    }
    if (space.state === "deleted") {
      return { status: 410, body: { reason: "deleted", ...(space.deletedAt ? { deletedAt: space.deletedAt } : {}) } };
    }
    if (space.passwordHash) {
      if (!req.password) return { status: 401, body: { reason: "password-required" } };
      if (!(await secretMatches(req.password, space.passwordHash))) {
        return { status: 401, body: { reason: "password-wrong" } };
      }
    }
    const identity = normaliseIdentity(req.identity);
    const isHost = !!req.hostKey && (await secretMatches(req.hostKey, space.hostKeyHash));
    const role = currentRole(space, identity, isHost);
    if (!role) return { status: 401, body: { reason: "not-invited" } };
    const t = now();
    const ticket = signTicket(ticketKey(deps.secret), {
      kind: "draft-space",
      v: 1,
      spaceId: space.id,
      identity,
      role,
      exp: t + DRAFT_SPACE_TICKET_TTL_MS,
    });
    return {
      status: 200,
      body: {
        spaceId: space.id,
        title: space.title,
        state: space.state,
        role,
        mode: space.mode,
        ticket,
        drawings: deps.store.listDraftSpaceDrawings(space.id),
        assets: deps.store.listDraftSpaceAssets(space.id),
      },
    };
  }

  async function summary(a: { spaceId: string; authorization?: string }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "open");
    if (!g.ok) return g.reply;
    return {
      status: 200,
      body: {
        spaceId: g.space.id,
        title: g.space.title,
        state: g.space.state,
        role: g.claims.role,
        mode: g.space.mode,
        openRole: g.space.openRole,
        drawings: deps.store.listDraftSpaceDrawings(g.space.id),
        assets: deps.store.listDraftSpaceAssets(g.space.id),
      },
    };
  }

  async function createDrawing(a: { spaceId: string; authorization?: string; body: unknown }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "createDrawing");
    if (!g.ok) return g.reply;
    const req = CreateDraftDrawingRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "a drawing needs a name" } };
    const drawingId = newDraftDrawingId(random);
    const roomId = draftSpaceDrawingRoom(g.space.id, drawingId);
    const rec = {
      spaceId: g.space.id,
      drawingId,
      name: req.data.name,
      roomId,
      createdBy: g.claims.identity,
      createdAt: now(),
    };
    deps.store.createDraftSpaceDrawing(rec);
    return { status: 201, body: rec };
  }

  async function putCheckpoint(a: {
    spaceId: string;
    drawingId: string;
    authorization?: string;
    body: unknown;
  }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "checkpoint");
    if (!g.ok) return g.reply;
    const drawing = deps.store.getDraftSpaceDrawing(g.space.id, a.drawingId);
    if (!drawing) return { status: 404, body: { reason: "no such drawing" } };
    const req = PutDraftCheckpointRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "send { branch, seq, snapshot }" } };
    const cp = DraftCheckpointSchema.parse({
      branch: req.data.branch,
      seq: req.data.seq,
      createdAt: now(),
      createdBy: g.claims.identity,
      snapshot: req.data.snapshot,
    });
    deps.store.putDraftCheckpoint(drawing.roomId, cp);
    return {
      status: 200,
      body: {
        spaceId: g.space.id,
        drawingId: drawing.drawingId,
        roomId: drawing.roomId,
        branch: cp.branch,
        seq: cp.seq,
        createdAt: cp.createdAt,
        createdBy: cp.createdBy,
      },
    };
  }

  async function getCheckpoint(a: {
    spaceId: string;
    drawingId: string;
    branch: string;
    authorization?: string;
  }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "open");
    if (!g.ok) return g.reply;
    const drawing = deps.store.getDraftSpaceDrawing(g.space.id, a.drawingId);
    if (!drawing) return { status: 404, body: { reason: "no such drawing" } };
    const cp = deps.store.latestDraftCheckpoint(drawing.roomId, a.branch);
    if (!cp) return { status: 404, body: { reason: "no checkpoint on this branch" } };
    const tailDeltas = deps.store.countDraftDeltasAfter(drawing.roomId, a.branch, cp.seq);
    return { status: 200, body: { checkpoint: cp, tailDeltas } };
  }

  async function putAsset(a: {
    spaceId: string;
    name: string | null;
    claimedSha256: string | null;
    contentType: string | null;
    bytes: Uint8Array;
    sha256: string;
    authorization?: string;
  }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "assetUpload");
    if (!g.ok) return g.reply;
    if (!a.name || !SAFE_ASSET_NAME_RE.test(a.name) || a.name.includes("..")) {
      return { status: 400, body: { reason: "an asset needs a plain filename (no /, \\, or ..)" } };
    }
    if (!a.claimedSha256 || !SHA256_RE.test(a.claimedSha256)) {
      return { status: 400, body: { reason: "send the sha256 of the bytes (?sha256=<64 hex>)" } };
    }
    if (a.claimedSha256 !== a.sha256) {
      return { status: 422, body: { reason: "the bytes received do not match the sha256 sent", received: a.sha256 } };
    }
    const ct = a.contentType && SAFE_CT_RE.test(a.contentType.trim()) ? a.contentType.trim() : "application/octet-stream";
    const asset = {
      spaceId: g.space.id,
      assetId: newDraftAssetId(random),
      name: a.name,
      contentType: ct,
      sha256: a.sha256,
      bytes: a.bytes.length,
      uploadedBy: g.claims.identity,
      uploadedAt: now(),
    };
    deps.store.putDraftSpaceAsset(asset, a.bytes);
    return { status: 201, body: asset };
  }

  async function getAsset(a: {
    spaceId: string;
    assetId: string;
    authorization?: string;
    ifNoneMatch?: string;
  }): Promise<{ status: number; body: unknown; bytes?: Uint8Array; etag?: string; contentType?: string; name?: string }> {
    const g = await asRole(a.authorization, a.spaceId, "open");
    if (!g.ok) return g.reply;
    const asset = deps.store.getDraftSpaceAsset(g.space.id, a.assetId);
    if (!asset) return { status: 404, body: { reason: "no such asset" } };
    const etag = `"${asset.sha256}"`;
    if (a.ifNoneMatch === etag) return { status: 304, body: null, etag };
    const bytes = await deps.store.getBlob(`draft-asset/${asset.sha256}`);
    if (!bytes) return { status: 500, body: { reason: "asset blob missing on server" } };
    return { status: 200, body: null, bytes, etag, contentType: asset.contentType, name: asset.name };
  }

  async function listInvites(a: { spaceId: string; authorization?: string }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "invite");
    if (!g.ok) return g.reply;
    return {
      status: 200,
      body: { mode: g.space.mode, openRole: g.space.openRole, invites: deps.store.listDraftSpaceInvites(g.space.id) },
    };
  }

  async function putInvite(a: { spaceId: string; authorization?: string; body: unknown }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "invite");
    if (!g.ok) return g.reply;
    const req = DraftSpaceInviteRequestSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "an invite is { email, role: view | edit | manage }" } };
    const email = normaliseIdentity(req.data.email);
    const prior = deps.store.listDraftSpaceInvites(g.space.id).find((i) => i.email === email);
    if ((req.data.role === "manage" || prior?.role === "manage") && !mayTakeDraftSpace(g.claims.role, "grantManage")) {
      return { status: 403, body: { reason: "only the host can grant Manage or change someone who has it" } };
    }
    deps.store.putDraftSpaceInvite({ spaceId: g.space.id, email, role: req.data.role, invitedAt: now() });
    return { status: 200, body: { email, role: req.data.role } };
  }

  async function removeInvite(a: { spaceId: string; authorization?: string; body: unknown }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "invite");
    if (!g.ok) return g.reply;
    const req = DraftSpaceInviteRemoveSchema.safeParse(a.body);
    if (!req.success) return { status: 400, body: { reason: "send { email }" } };
    const email = normaliseIdentity(req.data.email);
    const prior = deps.store.listDraftSpaceInvites(g.space.id).find((i) => i.email === email);
    if (!prior) return { status: 404, body: { reason: "not on the list" } };
    if (prior.role === "manage" && !mayTakeDraftSpace(g.claims.role, "grantManage")) {
      return { status: 403, body: { reason: "only the host can remove someone who has Manage" } };
    }
    deps.store.removeDraftSpaceInvite(g.space.id, email);
    return { status: 200, body: { removed: email } };
  }

  async function remove(a: { spaceId: string; authorization?: string }): Promise<DraftSpaceReply> {
    const g = await asRole(a.authorization, a.spaceId, "delete");
    if (!g.ok) return g.reply;
    const ok = deps.store.deleteDraftSpace(g.space.id, now());
    if (!ok) return { status: 410, body: { reason: "deleted" } };
    deps.rooms?.discardWhere((id) => draftSpaceIdOfRoom(id) === g.space.id, "this Draft Space was deleted", "unauthorized");
    return { status: 200, body: { deleted: true } };
  }

  async function admitToRoom(
    token: string | undefined,
    room: string,
  ): Promise<null | { ok: true; role: WireRole; identity: string; context: { kind: "draft-space"; spaceId: string } } | { ok: false; message: string }> {
    const spaceId = draftSpaceIdOfRoom(room);
    if (!spaceId) return null;
    if (!isWellFormedDraftSpaceRoom(room)) return { ok: false, message: "not a room this Draft Space can have" };
    const t = checkDraftSpaceTicket(deps.secret, token ?? "", now());
    if (!t.ok) return { ok: false, message: t.reason };
    if (t.claims.spaceId !== spaceId) return { ok: false, message: "this ticket is for a different Draft Space" };
    const space = deps.store.getDraftSpace(spaceId);
    if (!space || space.state === "deleted") return { ok: false, message: "this Draft Space no longer exists" };
    const role = currentRole(space, t.claims.identity, t.claims.role === "host");
    if (!role) return { ok: false, message: "you are no longer in this Draft Space" };
    const parsed = parseRoomId(room);
    if (parsed?.scope === "doc" && !deps.store.getDraftSpaceDrawing(spaceId, parsed.docId!)) {
      return { ok: false, message: "there is no such drawing in this Draft Space" };
    }
    return { ok: true, role: wireRoleForDraft(role), identity: t.claims.identity, context: { kind: "draft-space", spaceId } };
  }

  async function writeGate(room: string, kind: string): Promise<{ code: ErrorCode; message: string } | null> {
    const spaceId = draftSpaceIdOfRoom(room);
    if (!spaceId) return null;
    const space = deps.store.getDraftSpace(spaceId);
    if (!space || space.state === "deleted") return { code: "unauthorized", message: "this Draft Space was deleted" };
    const parsed = parseRoomId(room);
    if (parsed?.scope === "project") {
      if (kind === "chatSend") return null;
      return { code: "unauthorized", message: "a Draft Space control room accepts chat only" };
    }
    if (kind === "draftPush" || kind === "draftBranch" || kind === "draftIdReq" || kind === "chatSend") return null;
    return { code: "unauthorized", message: "a Draft drawing room accepts Draft sync frames only" };
  }

  async function adminList(): Promise<DraftSpaceReply> {
    const spaces = deps.store.listDraftSpaces().map((s) => ({
      spaceId: s.id,
      title: s.title,
      host: s.host,
      state: s.state,
      mode: s.mode,
      openRole: s.openRole,
      createdAt: s.createdAt,
      drawings: deps.store.listDraftSpaceDrawings(s.id).length,
      assets: deps.store.listDraftSpaceAssets(s.id).length,
      ...(s.deletedAt !== undefined ? { deletedAt: s.deletedAt } : {}),
    }));
    return { status: 200, body: { draftSpaces: spaces } };
  }

  async function adminRekey(spaceId: string): Promise<DraftSpaceReply> {
    const s = deps.store.getDraftSpace(spaceId);
    if (!s) return { status: 404, body: { reason: "no such Draft Space" } };
    if (s.state === "deleted") return { status: 410, body: { reason: "deleted" } };
    const hostKey = random(32).toString("base64url");
    deps.store.updateDraftSpace({ ...s, hostKeyHash: await hashSecret(hostKey), updatedAt: now() });
    return { status: 200, body: { spaceId: s.id, hostKey } };
  }

  async function adminRemove(spaceId: string): Promise<DraftSpaceReply> {
    const s = deps.store.getDraftSpace(spaceId);
    if (!s) return { status: 404, body: { reason: "no such Draft Space" } };
    if (s.state === "deleted") return { status: 410, body: { reason: "deleted" } };
    deps.store.deleteDraftSpace(s.id, now());
    deps.rooms?.discardWhere((id) => draftSpaceIdOfRoom(id) === s.id, "this Draft Space was deleted by the server's administrator", "unauthorized");
    return { status: 200, body: { spaceId: s.id, deleted: true } };
  }

  return {
    create,
    join,
    summary,
    createDrawing,
    putCheckpoint,
    getCheckpoint,
    putAsset,
    getAsset,
    listInvites,
    putInvite,
    removeInvite,
    remove,
    admitToRoom,
    writeGate,
    adminList,
    adminRekey,
    adminRemove,
  };
}

export type DraftSpaceService = ReturnType<typeof createDraftSpaceService>;
