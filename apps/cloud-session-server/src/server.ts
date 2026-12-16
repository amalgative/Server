/**
 * Amalgative Cloud — session-server. A stateless, horizontally-scaled room host:
 * the SAME @amalgative/sync-core engine as the self-hosted server, but backed by
 * cloud storage and gated by a CONNECT TICKET (minted by the control-plane) plus
 * per-tenant SEAT METERING. Any replica can host any room; the control-plane's
 * rendezvous routing pins each room to one replica.
 *
 * Auth on join: verify the HMAC ticket → it names the tenant, seat, paid-seat
 * count, the holder's ROLE, and the exact room it's good for. An editor or owner
 * claims a seat; the (N+1)th concurrent seat over the tenant's plan is rejected
 * with `seat_limit`, and on disconnect the seat is released.
 *
 * ⚠ **A viewer or commenter claims nothing and is admitted at the cap** —
 * `amalgative_manage` §16.4's "metering counts members holding Editor rights or
 * above", which §14.3 needs: the twenty people who actually know the status are
 * not the people paying for seats.
 */
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync } from "node:fs";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { attachWsHost, type Authorizer, type RoomDomainEventListener } from "@amalgative/ws-host";
import { verifyTicket, SeatMeter, metersASeat } from "@amalgative/licensing";
import { MemoryStore, CloudStore, FakePg, FakeRedis, FakeS3, type RoomStore, type PermissionStore } from "@amalgative/storage";
import { PRODUCT_SCHEMA_VERSIONS, resolveGrant } from "@amalgative/protocol";
import { loadConfig, usesFakes, type SessionConfig } from "./config.ts";

const NAME = "amalgative-session-server";
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export interface SessionHandle {
  url: string;
  port: number;
  manager: RoomManager;
  close(): Promise<void>;
}

/** Build the RoomStore for this node (fakes locally, real cloud drivers otherwise). */
async function makeStore(config: SessionConfig): Promise<RoomStore> {
  if (usesFakes(config)) {
    console.error(`[${NAME}] WARNING: no DATABASE_URL — running with in-memory cloud fakes (not for production).`);
    const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
    await store.migrate();
    return store;
  }
  const { makeRealDrivers } = await import("./drivers.ts");
  const drivers = await makeRealDrivers(config);
  const store = new CloudStore(drivers);
  await store.migrate();
  return store;
}

export async function startSessionServer(
  config: SessionConfig,
  override?: { store?: RoomStore; permissions?: PermissionStore; onDomainEvent?: RoomDomainEventListener },
): Promise<SessionHandle> {
  const store = override?.store ?? (await makeStore(config));
  /**
   * The workspace permission model (`amalgative_manage` D15(i)).
   *
   * ⚠ **A real node uses its own `CloudStore`**, which implements `PermissionStore`
   * over the same Postgres as of 2026-07-30 — so a deployed session server resolves
   * grants instead of landing every sheet reader on `DENY_ALL`.
   *
   * ⚠ **A store that is not one stays absent rather than being faked.** The memory
   * store has no permissions, and `DENY_ALL` is the honest answer for a node that
   * cannot look anybody up — never "no restrictions".
   */
  const permissions =
    override?.permissions ?? (store instanceof CloudStore ? store : undefined);
  const manager = new RoomManager(store, { ...DEFAULT_MANAGER_CONFIG, maxMembers: config.maxMembersPerRoom });

  // Per-tenant paid-seat caps, learned from the tickets we verify.
  const caps = new Map<string, number>();
  const seatMeter = new SeatMeter((tenantId) => caps.get(tenantId) ?? 0);

  const authorize: Authorizer = async (hello, ref) => {
    const res = verifyTicket(config.ticketSecret, hello.token);
    if (!res.ok || !res.claims) return { ok: false, code: "unauthorized", message: res.reason ?? "bad ticket" };
    const c = res.claims;
    if (c.room !== ref.room) return { ok: false, code: "unauthorized", message: "ticket/room mismatch" };
    caps.set(c.tenantId, c.seats);
    // ⚠ **A viewer or commenter costs nothing and is admitted at the cap**
    // (`amalgative_manage` §16.4 / §14.3). Metering every connection would refuse a
    // subcontractor with `seat_limit` because the firm's editors filled the plan —
    // which quietly deletes §14.2's dynamic views and §14.3's free viewers, the two
    // features that make the schedule get updated by anyone but the scheduler.
    /**
     * The SHEET grant — `amalgative_manage` D15(i).
     *
     * ⚠ **Resolved from the SIGNED claims, which is what makes it worth anything.**
     * The identity is one the control plane authenticated and put in the ticket
     * (`docs/hosting.md` §2.8, closed 2026-07-30); nothing here believes the client
     * about who it is. ⚠ **The workspace IS the tenant** — a room id carries a
     * project and never a workspace.
     *
     * ⚠ Null is `DENY_ALL`, and every path that can produce it is ordinary rather
     * than exceptional: no permission store on this node, no model for the tenant,
     * a ticket minted before identities existed, or a reader the workspace has not
     * named. All four are "sees nothing", never "sees everything".
     */
    const grant = permissions && c.identity ? await sheetGrantFor(permissions, c.tenantId, c.identity, ref.room) : null;
    const withGrant = <T extends object>(auth: T): T => ({
      ...auth,
      ...(c.identity ? { identity: c.identity } : {}),
      ...(grant ? { grant } : {}),
    });

    if (!metersASeat(c.role)) {
      return withGrant({ ok: true, role: c.role });
    }
    if (!seatMeter.acquire(c.tenantId, c.seatKey)) {
      return { ok: false, code: "seat_limit", message: `tenant at its ${c.seats}-seat limit` };
    }
    // ⚠ `onClose` is registered ONLY on the branch that actually claimed a seat.
    // An unconditional release would decrement a seat this connection never took —
    // and with reference counting that is somebody else's live seat.
    return withGrant({ ok: true, role: c.role, onClose: () => seatMeter.release(c.tenantId, c.seatKey) });
  };

  /** This reader's grant in this tenant's workspace, or null for none. */
  async function sheetGrantFor(store: PermissionStore, tenantId: string, identity: string, roomId: string) {
    const model = await store.loadPermissions(tenantId);
    if (!model) return null;
    const room = await manager.get(roomId);
    const state = room.sheetStateForHost(tenantId);
    return resolveGrant({ model, path: { workspace: tenantId }, reader: { id: identity }, sheet: state });
  }

  const httpServer = createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, rooms: manager.size() }));
    } else if (req.url === "/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: NAME,
          version: VERSION,
          license: "Apache-2.0",
          rooms: manager.size(),
          schemas: PRODUCT_SCHEMA_VERSIONS,
        }),
      );
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const wss = attachWsHost(httpServer, { manager, authorize, onDomainEvent: override?.onDomainEvent });

  await new Promise<void>((resolve) => httpServer.listen(config.port, config.host, resolve));
  const addr = httpServer.address();
  const port = typeof addr === "object" && addr ? addr.port : config.port;
  console.error(`[${NAME}] listening on ws://${config.host}:${port} (public ${config.publicUrl})`);

  // Heartbeat room/conn counts to the control-plane for autoscaling + routing.
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  if (config.controlPlaneUrl && config.heartbeatMs > 0) {
    const beat = async () => {
      try {
        await fetch(`${config.controlPlaneUrl}/pool/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: config.publicUrl, rooms: manager.size(), conns: wss.clients.size }),
        });
      } catch {
        /* CP may be momentarily unreachable; next beat retries */
      }
    };
    void beat();
    heartbeat = setInterval(beat, config.heartbeatMs);
    heartbeat.unref?.();
  }

  return {
    url: config.publicUrl,
    port,
    manager,
    async close() {
      if (heartbeat) clearInterval(heartbeat);
      if (wss.clients.size > 0) {
        for (const ws of wss.clients) {
          if (ws.readyState === 1) {
            try {
              ws.close(1001, "server_shutdown");
            } catch {
              /* ignore */
            }
          }
        }
        const deadline = Date.now() + 500;
        while (wss.clients.size > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        for (const ws of wss.clients) {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await manager.shutdown();
      await store.close();
    },
  };
}

/**
 * ⚠⚠ **`fileURLToPath`, never `` `file://${process.argv[1]}` ``.** `import.meta.url`
 * is a URL and is percent-ENCODED; `process.argv[1]` is a plain filesystem path and
 * is not. For a checkout at `~/Dev/Amalgative Server/` the two read
 * `…/Amalgative%20Server/…` and `…/Amalgative Server/…`, the comparison is FALSE,
 * and this module decides it was imported when it was in fact run.
 *
 * ⛔ **The failure is silent and the exit code is 0.** Nothing starts, nothing
 * listens, nothing is logged, and `npm run session-server` returns success having
 * served nothing — so a client that cannot connect looks like a client bug. Any
 * space ANYWHERE above this repo does it, which makes it a property of where the
 * checkout SITS: green on `~/dev/servers`, dead on `~/Dev/Amalgative Server`.
 *
 * ⚠ Same family as `noNulBytes.test.ts`'s `.pathname` fix (`f4fd548`) — a file URL
 * decoded by string surgery instead of by `fileURLToPath`. There were THREE identical
 * copies of this line, one per app under `apps/`; `entrypointGuard.test.ts`
 * now EXECUTES each of them from a directory whose name contains a space.
 */
/*
 * ⚠⚠ BOTH SIDES THROUGH realpathSync (2026-09-23). Node resolves `import.meta.url` to the
 * REAL path while `process.argv[1]` stays as typed, so a server started through ANY
 * symlink — macOS's own /var -> /private/var, a symlinked checkout, a linked `~/Dev` —
 * compared two different strings for one file and exited 0 having served nothing.
 * Measured: false through /var/folders AND through an ordinary symlinked directory on
 * this Mac. packages/protocol/test/entrypointGuard.test.ts had been reporting exactly
 * this on every Mac; it was read as environmental noise.
 */
const invokedDirectly =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (invokedDirectly) {
  startSessionServer(loadConfig())
    .then((handle) => {
      let closing = false;
      const stop = () => {
        if (closing) return;
        closing = true;
        handle.close().then(() => process.exit(0), () => process.exit(1));
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

// Keep MemoryStore importable for a lightweight local run without the cloud path.
export { MemoryStore };
