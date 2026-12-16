/**
 * @amalgative/sync-core — the transport-agnostic collaboration room engine.
 * LWW conflict resolution over the vendored markup model, presence, bounded
 * op-log for reconnect deltas, and a room manager with idle eviction. No
 * sockets, storage, or auth — those are wrapped around it by each app.
 */
export * from "./lww.ts";
export * from "./connection.ts";
export * from "./room.ts";
export * from "./roomManager.ts";
export * from "./collection.ts";
