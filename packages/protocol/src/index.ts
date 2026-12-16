/**
 * @amalgative/protocol — the versioned wire contract shared by every server
 * (self-hosted + cloud) and, by mirror, the editor's collab client. Pure
 * schemas + types, no runtime/transport dependencies.
 */
export * from "./markup.ts";
export * from "./ops.ts";
export * from "./messages.ts";
// Manage's §14 filtering (docs/hosting.md §2.6). Vendored from
// amalgative_manage/src/model/permissions.ts — see the file header.
export * from "./sheetPermissions.ts";
// Manage's sheet ops (ROADMAP 4.2). Vendored from
// amalgative_manage/src/model/wire.ts — see the file header.
export * from "./sheet.ts";
// The permission model a workspace AUTHORS, and grant resolution over it
// (amalgative_manage D15(i)). Vendored from
// amalgative_manage/src/model/permissions.ts — see the file header.
export * from "./permissionModel.ts";
// Published read-only links (amalgative_manage spec.md §14.3, docs/hosting.md §2.7).
export * from "./publishedLink.ts";
// §13.1's comment ops — the SEVENTH vendored schema (amalgative_manage plan.md D18).
// Vendored from amalgative_manage/src/model/commentWire.ts. ⚠ Manage authors, this
// repo validates — the ordinary direction, unlike history.ts below. ⚠ Its own
// COMMENT_SCHEMA_VERSION, deliberately not the sheet's. See the file header for D18's
// merge model, and do not collapse the five ops into one: the separation IS the
// conflict resolution.
export * from "./comment.ts";
// Draft's version deltas — the EIGHTH vendored schema, and the THIRD client product
// (amalgative_draft spec.md §18, plan.md 7.2c). Vendored from
// amalgative_draft/src/engine/version/versionLog.ts. ⚠ Draft is NOT last-writer-wins:
// a Draft room appends and orders, and the merge runs on the CLIENT. See the header.
export * from "./draft.ts";
export * from "./draftSpaces.ts";
// §13.4's history — the SIXTH vendored schema (amalgative_manage plan.md D16).
// Vendored from amalgative_manage/src/model/history.ts. ⚠ Manage owns the SHAPE;
// this repo owns the CONTENT, because D16 makes the server authoritative. See the
// file header — that split is not how the other five couplings work.
export * from "./history.ts";
// Huddles (docs/HUDDLE.md Part A) — coupling (11). ⚠ THIS repo owns the shape and
// Redline mirrors it (src/ipc/huddleProtocol.ts), the (4)/(6) direction: every Huddle
// record is server-authored. Its own HUDDLE_SCHEMA_VERSION. See the file header for
// what deliberately does NOT change (PROTOCOL_VERSION, hello, the markup SCHEMA_VERSION).
export * from "./huddle.ts";
export * from "./huddleRooms.ts";
export * from "./chat.ts";
// The Plan Room (docs/PLANROOM.md) — coupling (12). ⚠ THIS repo owns the shape and Redline
// mirrors it, (11)'s direction. Its own PLANROOM_SCHEMA_VERSION. ⚠ It adds NO frame and NO
// error code to messages.ts — see the file header for what deliberately does not change.
export * from "./planroom.ts";
export * from "./extensions.ts";
