/**
 * In-memory ring buffer for recent server log lines and an authenticated Server-Sent Events
 * broadcaster for real-time updates in the `/admin` workbench.
 */

import { type ServerResponse } from "node:http";

export interface LogEntry {
  id: number;
  at: number;
  level: "info" | "warn" | "error";
  scope: string;
  message: string;
}

export class LogBuffer {
  readonly #max: number;
  #nextId = 1;
  #entries: LogEntry[] = [];

  constructor(max = 250) {
    this.#max = max;
  }

  push(level: LogEntry["level"], scope: string, message: string, at = Date.now()): LogEntry {
    const entry: LogEntry = { id: this.#nextId++, at, level, scope, message };
    this.#entries.push(entry);
    if (this.#entries.length > this.#max) {
      this.#entries.splice(0, this.#entries.length - this.#max);
    }
    return entry;
  }

  list(limit = 100): LogEntry[] {
    const n = Math.max(1, Math.min(limit, this.#max));
    return this.#entries.slice(-n).reverse();
  }
}

export class AdminEventBus {
  readonly #clients = new Set<ServerResponse>();
  readonly #maxClients: number;
  readonly #pingTimer: ReturnType<typeof setInterval>;

  constructor(maxClients = 20) {
    this.#maxClients = maxClients;
    this.#pingTimer = setInterval(() => {
      for (const res of this.#clients) {
        try {
          res.write(": ping\n\n");
        } catch {
          this.#clients.delete(res);
        }
      }
    }, 25_000);
    this.#pingTimer.unref();
  }

  add(res: ServerResponse): boolean {
    if (this.#clients.size >= this.#maxClients) return false;
    this.#clients.add(res);
    res.on("close", () => this.#clients.delete(res));
    res.on("error", () => this.#clients.delete(res));
    return true;
  }

  publish(event: string, data: unknown): void {
    if (this.#clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.#clients) {
      try {
        res.write(payload);
      } catch {
        this.#clients.delete(res);
      }
    }
  }

  size(): number {
    return this.#clients.size;
  }

  close(): void {
    clearInterval(this.#pingTimer);
    for (const res of this.#clients) {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
    this.#clients.clear();
  }
}
