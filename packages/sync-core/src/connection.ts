/**
 * The transport seam. `sync-core` never imports `ws` (or any socket lib) — it
 * talks to this interface, so the same Room engine runs behind a raw WebSocket
 * (self-hosted + cloud), an in-process pipe (tests), or a Redis-backed relay
 * (cloud room migration) with zero changes.
 */
import type { ServerMsg } from "@amalgative/protocol";

export interface Connection {
  /** Stable per-connection id (the client's `clientId`). */
  readonly id: string;
  /** Deliver a server frame to this client. Must not throw. */
  send(msg: ServerMsg): void;
  /** Close the connection (optionally with a reason for logs). */
  close(reason?: string): void;
}
