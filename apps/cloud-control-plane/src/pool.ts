/**
 * The pool of session-servers the control-plane routes rooms to. Session-servers
 * self-register with a heartbeat (POST /pool/register); stale entries age out.
 *
 * Routing uses RENDEZVOUS (highest-random-weight) hashing: a room maps to the
 * server maximizing hash(server.url + room). This keeps a room pinned to one
 * server (so its in-memory state is authoritative) AND only remaps the minimal
 * set of rooms when the pool grows/shrinks — the property that makes "add
 * instances as load rises" safe without reshuffling every live room.
 */
import { createHash } from "node:crypto";

export interface SessionNode {
  url: string;
  rooms: number;
  conns: number;
  lastSeen: number;
}

export class SessionPool {
  private readonly nodes = new Map<string, SessionNode>();
  private readonly staleMs: number;
  private readonly now: () => number;

  constructor(staleMs = 30_000, now: () => number = () => Date.now()) {
    this.staleMs = staleMs;
    this.now = now;
  }

  register(url: string, rooms: number, conns: number): void {
    this.nodes.set(url, { url, rooms, conns, lastSeen: this.now() });
  }

  /** Seed a node without a heartbeat (single-node local run). */
  seed(url: string): void {
    this.register(url, 0, 0);
  }

  private healthy(): SessionNode[] {
    const cutoff = this.now() - this.staleMs;
    return [...this.nodes.values()].filter((n) => n.lastSeen >= cutoff);
  }

  /** Pick the session-server that owns `roomId` (rendezvous hashing). */
  route(roomId: string): SessionNode | null {
    const nodes = this.healthy();
    if (nodes.length === 0) return null;
    let best: SessionNode | null = null;
    let bestScore = "";
    for (const n of nodes) {
      const score = createHash("sha1").update(`${n.url}\u0000${roomId}`).digest("hex");
      if (score > bestScore) {
        bestScore = score;
        best = n;
      }
    }
    return best;
  }

  /** All registered nodes (healthy first) with their staleness, for the console. */
  list(): (SessionNode & { healthy: boolean })[] {
    const cutoff = this.now() - this.staleMs;
    return [...this.nodes.values()].map((n) => ({ ...n, healthy: n.lastSeen >= cutoff }));
  }

  metrics(): { nodes: number; rooms: number; conns: number } {
    const healthy = this.healthy();
    return {
      nodes: healthy.length,
      rooms: healthy.reduce((a, n) => a + n.rooms, 0),
      conns: healthy.reduce((a, n) => a + n.conns, 0),
    };
  }
}
