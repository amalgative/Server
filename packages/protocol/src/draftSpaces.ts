import { z } from "zod";
import { parseRoomId } from "./roomId.ts";

export const DRAFT_SPACE_ID_RE = /^dr-[a-z2-7]{16}$/;
export const DraftSpaceIdSchema = z.string().regex(DRAFT_SPACE_ID_RE, "not a Draft Space id (dr- + 16 base32)");
export const isDraftSpaceId = (s: string): boolean => DRAFT_SPACE_ID_RE.test(s);

export const DRAFT_DRAWING_ID_RE = /^dwg-[a-z2-7]{12}$/;
export const DraftDrawingIdSchema = z.string().regex(DRAFT_DRAWING_ID_RE, "not a Draft drawing id (dwg- + 12 base32)");

export const DRAFT_ASSET_ID_RE = /^ast-[a-z2-7]{12}$/;
export const DraftAssetIdSchema = z.string().regex(DRAFT_ASSET_ID_RE, "not a Draft asset id (ast- + 12 base32)");

export const DRAFT_SPACE_STATES = ["open", "deleted"] as const;
export type DraftSpaceState = (typeof DRAFT_SPACE_STATES)[number];
export const DraftSpaceStateSchema = z.enum(DRAFT_SPACE_STATES);

export const DRAFT_SPACE_MODES = ["invite", "open"] as const;
export type DraftSpaceMode = (typeof DRAFT_SPACE_MODES)[number];
export const DraftSpaceModeSchema = z.enum(DRAFT_SPACE_MODES);

export const DRAFT_SPACE_INVITE_ROLES = ["view", "edit", "manage"] as const;
export type DraftSpaceInviteRole = (typeof DRAFT_SPACE_INVITE_ROLES)[number];
export const DraftSpaceInviteRoleSchema = z.enum(DRAFT_SPACE_INVITE_ROLES);

export const DRAFT_SPACE_ROLES = ["view", "edit", "manage", "host"] as const;
export type DraftSpaceRole = (typeof DRAFT_SPACE_ROLES)[number];
export const DraftSpaceRoleSchema = z.enum(DRAFT_SPACE_ROLES);

export const draftSpaceControlRoom = (spaceId: string): string => `project:${spaceId}`;
export const draftSpaceDrawingRoom = (spaceId: string, drawingId: string): string => `doc:${spaceId}/${drawingId}`;

export function draftSpaceIdOfRoom(room: string): string | null {
  const r = parseRoomId(room);
  return r && isDraftSpaceId(r.projectId) ? r.projectId : null;
}

export function isWellFormedDraftSpaceRoom(room: string): boolean {
  const r = parseRoomId(room);
  if (!r || !isDraftSpaceId(r.projectId)) return false;
  return r.scope === "project" || DraftDrawingIdSchema.safeParse(r.docId).success;
}

export const CreateDraftSpaceRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    identity: z.string().trim().min(1).max(320),
    hostCode: z.string().min(1).max(200).optional(),
    mode: DraftSpaceModeSchema.default("open"),
    openRole: z.enum(["view", "edit"]).default("edit"),
    password: z.string().min(1).max(200).optional(),
  })
  .strict();

export const JoinDraftSpaceRequestSchema = z
  .object({
    code: z.string().trim().min(1).max(200),
    identity: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(200).optional(),
    hostKey: z.string().min(1).max(200).optional(),
  })
  .strict();

export const CreateDraftDrawingRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
  })
  .strict();

export const PutDraftCheckpointRequestSchema = z
  .object({
    branch: z.string().trim().min(1).max(120),
    seq: z.number().int().nonnegative(),
    snapshot: z.record(z.unknown()),
  })
  .strict();

export const DraftSpaceInviteRequestSchema = z
  .object({
    email: z.string().trim().min(3).max(254),
    role: DraftSpaceInviteRoleSchema,
  })
  .strict();

export const DraftSpaceInviteRemoveSchema = z
  .object({
    email: z.string().trim().min(1).max(254),
  })
  .strict();

const DRAFT_SPACE_PERMS: Readonly<Record<DraftSpaceRole, ReadonlySet<string>>> = {
  view: new Set(["open"]),
  edit: new Set(["open", "edit", "checkpoint", "assetUpload"]),
  manage: new Set(["open", "edit", "checkpoint", "assetUpload", "createDrawing", "invite"]),
  host: new Set(["open", "edit", "checkpoint", "assetUpload", "createDrawing", "invite", "grantManage", "delete"]),
};

export function mayTakeDraftSpace(role: DraftSpaceRole, action: string): boolean {
  return DRAFT_SPACE_PERMS[role].has(action);
}
