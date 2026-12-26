/**
 * @amalgative/storage — pluggable persistence for room hosts. One `RoomStore`
 * interface, three backends: memory (tests), sqlite (self-hosted, mirrors
 * `.amed`), cloud (Postgres + Redis + S3 via injected clients).
 */
export type { RoomStore } from "./store.ts";
export {
  DiskBlobStore,
  MemoryBlobStore,
  blobStoreFromS3,
  type BlobMeta,
  type BlobStore,
  type S3CompatibleBlobTarget,
} from "./blobs.ts";
// The authored permission model (amalgative_manage D15(i)). SqliteStore implements
// this alongside RoomStore; MemoryPermissionStore is the test/ephemeral one.
export type { PermissionStore } from "./permissions.ts";
export { MemoryPermissionStore, PgPermissionStore, type PgQuery } from "./permissions.ts";
export {
  MemoryPublishedLinkStore,
  MemoryPublishedArtifactStore,
  artifactIsIntact,
  LinkRateLimiter,
  DEFAULT_LINK_RATE_LIMIT,
  SERVED_CAPABILITIES,
  type PublishedLinkStore,
  type PublishedArtifactStore,
  type RateLimit,
} from "./publishedLinks.ts";
// §13.4's history (amalgative_manage D16). ⚠ APPEND-ONLY, and deliberately NOT the
// op log — that is pruned on every snapshot. Nothing here narrows; Room does.
export {
  MemorySheetHistoryStore,
  DEFAULT_HISTORY_PAGE,
  type SheetHistoryStore,
} from "./sheetHistory.ts";
export { MemoryStore } from "./memory.ts";
export {
  SqliteStore,
  type AuditEntry,
  type WebhookRecord,
  type MemberRecord,
  type AuthChallengeRow,
  type AuthSessionRow,
  type DraftSpaceRecord,
  type DraftSpaceInviteRecord,
  type DraftSpaceDrawingRecord,
  type DraftSpaceAssetRecord,
  type SignRequestRow,
  type MailAutoReplyRuleRecord,
  type ServiceToggleRecord,
  type RecordEventRowInput,
  type RecordBlobMeta,
  type RecordWorkspaceSummary,
  type RecordPortalLinkRecord,
} from "./sqlite.ts";
export { hasChatStore, CHAT_PAGE_MAX, type ChatStore } from "./chat.ts";
export { CloudStore } from "./cloud.ts";
export type { PgLike, RedisLike, S3Like, CloudStoreDeps } from "./cloud.ts";
export { FakePg, FakeRedis, FakeS3 } from "./cloudFakes.ts";
// Huddles (docs/HUDDLE.md §A2.1). ⚠ A CAPABILITY on the room store, like DraftStore:
// SqliteStore and MemoryStore implement it, CloudStore does not — which is 0.7.3 being
// self-hosted only, stated in code. The room store owns it because deleting a Huddle
// must delete rooms AND release shared, content-addressed PDF blobs in one transaction.
export {
  hasHuddleStore,
  pdfBlobKey,
  huddleControlRoom,
  huddleDocumentRoom,
  huddleBlobPrefix,
  huddleLinkPrefix,
  isRoomOfHuddle,
  isDueForPurge,
  tombstoneOf,
  RETENTION_ACTOR,
  type PurgeOptions,
  type HuddleStore,
  type HuddleCapableStore,
  type HuddleRecord,
  type HuddleDocumentRecord,
  type AddDocumentResult,
  type DocumentPatch,
  type PatchDocumentResult,
  type HuddleInviteRecord,
  type HuddleRoundRecord,
  type HuddleEventRecord,
  type HuddleHostRecord,
  type HuddleVerificationRecord,
  type HuddleDeviceTokenRecord,
} from "./huddles.ts";
// Plan Rooms (docs/PLANROOM.md §2.1). ⚠ A CAPABILITY on the room store, like HuddleStore, and
// for the same reason: deleting a file must delete its room AND release shared blobs in one
// transaction. ⚠⚠ The PDF reference count is ONE count across Huddles and Plan Rooms.
export {
  hasPlanroomStore,
  isRoomOfPlanroom,
  markupSetBlobKey,
  nameKey,
  planroomBlobPrefix,
  planroomTombstoneOf,
  retentionVictims,
  shareIsLive,
  type PlanroomStore,
  type PlanroomCapableStore,
  type PlanroomRecord,
  type PlanroomFileRecord,
  type PlanroomVersionRecord,
  type PlanroomInviteRecord,
  type PlanroomEventRecord,
  type PlanroomReviewRecord,
  type PlanroomMarkupSetRecord,
  type PlanroomShareRecord,
  type CheckoutRecord,
  type NewFile,
  type NewVersion,
  type FolderResult,
  type AddFileResult,
  type PatchFileResult,
  type DeleteFileResult,
  type CheckoutResult,
  type CheckinResult,
  type ReleaseResult,
  type PinResult,
  type MarkupSetResult,
} from "./planrooms.ts";
