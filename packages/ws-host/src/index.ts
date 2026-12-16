/**
 * @amalgative/ws-host — the WebSocket transport that binds @amalgative/sync-core
 * to a real server. Shared by the self-hosted server and the cloud
 * session-server; parameterized by an `Authorizer`.
 */
export * from "./host.ts";
export * from "./remoteMcp.ts";
