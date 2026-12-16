/**
 * Amalgative Cloud — control plane. The multi-tenant front door clients hit
 * FIRST to get routed to a room. It is stateless + horizontally scalable; all
 * durable state lives in Postgres/Redis (the TenantStore + SessionPool here are
 * the in-memory single-node stand-ins).
 *
 * Flow: client → POST /rooms/:id/route {tenantId, seatKey} → CP checks the
 * tenant's paid seat allowance, mints a short-lived HMAC connect ticket, picks
 * the session-server that owns the room (rendezvous hashing), and returns
 * {sessionUrl, ticket}. The client then opens a WebSocket to sessionUrl and
 * presents the ticket as its `hello.token`.
 *
 * Autoscaling: session-servers heartbeat their room/conn counts to /pool/register;
 * GET /metrics aggregates them for a CloudWatch/target-tracking policy that adds
 * ECS tasks as concurrent collaborations climb — pooled, not instance-per-client.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { readFileSync, realpathSync } from "node:fs";
import { createPublicKey, createHash, timingSafeEqual } from "node:crypto";
import { issueTicket, verify as verifyLicense, isActive, PRICES, billing } from "@amalgative/licensing";
import { effectiveRole, groupsOf, parseRoomId, PRODUCT_SCHEMA_VERSIONS, serverRole, type WireRole } from "@amalgative/protocol";
import { PgPermissionStore, type PermissionStore, type PgQuery } from "@amalgative/storage";
import { loadConfig, type ControlPlaneConfig } from "./config.ts";
import { TenantStore } from "./tenants.ts";
import { SessionPool } from "./pool.ts";

const NAME = "amalgative-control-plane";
const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export interface ControlPlaneHandle {
  url: string;
  port: number;
  tenants: TenantStore;
  pool: SessionPool;
  close(): Promise<void>;
}

/**
 * A `PermissionStore` over the configured Postgres, or `undefined`.
 *
 * ⚠ `pg` is an OPTIONAL peer dep, imported through a non-literal specifier so `tsc`
 * does not try to resolve it — the same arrangement `cloud-session-server/drivers.ts`
 * uses, and for the same reason: this package must install and run without it.
 */
async function pgPermissions(config: ControlPlaneConfig): Promise<PermissionStore | undefined> {
  if (!config.databaseUrl) return undefined;
  try {
    const pgSpec = "pg";
    const pgMod = (await import(pgSpec)) as {
      Pool?: new (o: unknown) => PgQuery;
      default?: { Pool: new (o: unknown) => PgQuery };
    };
    const Pool = pgMod.Pool ?? pgMod.default?.Pool;
    if (!Pool) return undefined;
    const store = new PgPermissionStore(new Pool({ connectionString: config.databaseUrl }));
    await store.migrate();
    return store;
  } catch (e) {
    // ⚠ Loud, and not fatal. See the note at the call site.
    console.error(`[${NAME}] no permission store (${(e as Error).message}) — ticket roles fall back to the request`);
    return undefined;
  }
}

export async function startControlPlane(
  config: ControlPlaneConfig,
  seed?: { tenants?: TenantStore; pool?: SessionPool; permissions?: PermissionStore },
): Promise<ControlPlaneHandle> {
  const tenants = seed?.tenants ?? new TenantStore();
  const pool = seed?.pool ?? new SessionPool();
  const entitlements = new billing.EntitlementStore();
  if (config.seedSessionUrl) pool.seed(config.seedSessionUrl);
  const consoleHtml = readFileSync(new URL("./console.html", import.meta.url), "utf8");

  /**
   * The permission store — `amalgative_manage` D15(i), and what makes §2.8's fix
   * RUN rather than merely exist.
   *
   * ⚠ **Built from `DATABASE_URL` when there is one**, so a real deployment
   * resolves a ticket's role from the model instead of believing its caller. An
   * injected store still wins, which is how the tests drive it.
   *
   * ⚠ **A missing driver or an unset URL is not fatal.** The endpoint is already
   * server-to-server, so falling back to the requested role is the documented
   * behaviour rather than a hole — and a control plane that refused to boot because
   * `pg` was not installed would take the whole cloud down to close a gap that only
   * matters once somebody is billed.
   */
  const permissions = seed?.permissions ?? (await pgPermissions(config));

  const server = createServer((req, res) =>
    route(req, res, { config, tenants, pool, entitlements, consoleHtml, permissions }).catch(() =>
      json(res, 500, { error: "internal" }),
    ),
  );
  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : config.port;
  const url = `http://${config.host}:${port}`;
  console.error(`[${NAME}] listening on ${url}`);

  return {
    url,
    port,
    tenants,
    pool,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.(); // drop pooled keep-alive sockets (fetch)
      });
    },
  };
}

interface Ctx {
  config: ControlPlaneConfig;
  tenants: TenantStore;
  pool: SessionPool;
  /**
   * The workspace permission model, when this deployment has one
   * (`amalgative_manage` D15(i)). ⚠ Optional, and its absence keeps a tenant
   * behaving exactly as it did before — see the resolution in `/route`.
   */
  permissions?: PermissionStore;
  entitlements: billing.EntitlementStore;
  consoleHtml: string;
}

function isOperator(req: IncomingMessage, ctx: Ctx): boolean {
  if (!ctx.config.operatorToken) return false;
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return false;
  const expected = createHash("sha256").update(`Bearer ${ctx.config.operatorToken}`).digest();
  const provided = createHash("sha256").update(auth).digest();
  return timingSafeEqual(provided, expected);
}

async function route(req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (req.method === "GET" && path === "/health") return json(res, 200, { ok: true });
  if (req.method === "GET" && path === "/info") {
    return json(res, 200, {
      name: NAME,
      version: VERSION,
      license: "Apache-2.0",
      schemas: PRODUCT_SCHEMA_VERSIONS,
    });
  }

  // ── Operator console (single page + its data/action endpoints) ──────────────
  if (req.method === "GET" && path === "/console") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ctx.consoleHtml);
    return;
  }
  if (req.method === "GET" && path === "/console/state") {
    if (!isOperator(req, ctx)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, {
      tenants: ctx.tenants.list().map((t) => ({ ...t, quota: ctx.tenants.quotaOf(t.id) })),
      pool: ctx.pool.list(),
      metrics: ctx.pool.metrics(),
      prices: PRICES,
    });
  }

  // Internal: a session-server reports a storage delta after (de)persisting a
  // blob. Shared-secret protected (the ticket secret doubles as the internal key).
  if (req.method === "POST" && path === "/usage/report") {
    if (req.headers["x-internal-secret"] !== ctx.config.ticketSecret) return json(res, 401, { error: "unauthorized" });
    const body = (await readJson(req)) as { tenantId?: string; deltaBytes?: number } | null;
    if (!body?.tenantId || typeof body.deltaBytes !== "number") return json(res, 400, { error: "tenantId + deltaBytes required" });
    ctx.tenants.addUsage(body.tenantId, body.deltaBytes);
    return json(res, 200, { ok: true, quota: ctx.tenants.quotaOf(body.tenantId) });
  }
  // Manual tenant upsert — for testing / comping accounts before Stripe is live.
  if (req.method === "POST" && path === "/console/tenants") {
    if (!isOperator(req, ctx)) return json(res, 401, { error: "unauthorized" });
    const body = (await readJson(req)) as { id?: string; subject?: string; seats?: number; exp?: number | null } | null;
    if (!body?.id) return json(res, 400, { error: "id required" });
    ctx.tenants.upsert({ id: body.id, subject: body.subject ?? body.id, seats: body.seats ?? 1, exp: body.exp ?? null });
    return json(res, 200, { ok: true });
  }

  if (req.method === "GET" && path === "/metrics") {
    const m = ctx.pool.metrics();
    if (url.searchParams.get("format") === "prom") {
      const text =
        `amed_session_nodes ${m.nodes}\n` +
        `amed_active_rooms ${m.rooms}\n` +
        `amed_active_connections ${m.conns}\n`;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(text);
      return;
    }
    return json(res, 200, m);
  }

  if (req.method === "POST" && path === "/pool/register") {
    const body = await readJson(req);
    const { url: nodeUrl, rooms, conns } = (body ?? {}) as { url?: string; rooms?: number; conns?: number };
    if (!nodeUrl) return json(res, 400, { error: "url required" });
    ctx.pool.register(nodeUrl, rooms ?? 0, conns ?? 0);
    return json(res, 200, { ok: true });
  }

  // POST /rooms/:room/route
  if (req.method === "POST" && path.startsWith("/rooms/") && path.endsWith("/route")) {
    /**
     * ⚠ **SERVER-TO-SERVER ONLY, as of 2026-07-30** (`amalgative_manage`
     * `docs/hosting.md` §2.8, decided by the user).
     *
     * This endpoint mints a signed ticket, and it used to sign whatever it was
     * told: an unauthenticated caller supplied `tenantId`, `seatKey` and `role`.
     * §2.8 has always named the role as the problem — "a client naming its own
     * role is a client choosing its own price" — but the role was never the whole
     * of it. **Resolving the role from a permission store keyed by an `identity`
     * in the same unauthenticated body would only have moved the lie one field
     * over**, from "I am an editor" to "I am Ann".
     *
     * So the caller has to be the trusted one. The product's own backend has
     * already authenticated the user; it mints the ticket, over the same shared
     * secret `/usage/report` uses. ⚠ **This is a deployment-contract change on
     * purpose** — anything calling this straight from a browser stops working, and
     * that is the hole closing rather than a regression.
     */
    if (req.headers["x-internal-secret"] !== ctx.config.ticketSecret) {
      return json(res, 401, { error: "unauthorized" });
    }
    const room = decodeURIComponent(path.slice("/rooms/".length, -"/route".length));
    const body = await readJson(req);
    const { tenantId, seatKey, role, identity } = (body ?? {}) as {
      tenantId?: string;
      seatKey?: string;
      role?: string;
      identity?: string;
    };
    if (!room || !tenantId || !seatKey) return json(res, 400, { error: "room, tenantId, seatKey required" });
    // ⚠ Validated against the wire's four roles, and an unrecognised one is
    // DROPPED rather than passed through — an unknown role would reach
    // `metersASeat`, which treats anything it does not recognise as… metered,
    // but relying on that would be relying on a default nobody chose here.
    const requested =
      role === "owner" || role === "editor" || role === "commenter" || role === "viewer"
        ? role
        : undefined;

    /**
     * The role, RESOLVED rather than believed — `amalgative_manage` D15(i).
     *
     * ⚠ **The workspace IS the tenant** (decided 2026-07-30). A room id carries a
     * project and never a workspace, and on cloud the tenant is the same boundary
     * under another name.
     *
     * ⚠ **A model that exists and does not name this identity is a REFUSAL**, not
     * a fallback to whatever was asked for. They are not a member of that
     * workspace, and issuing a ticket anyway is the whole failure this closes.
     *
     * ⚠ **No model at all falls back to the requested role**, and that is now
     * defensible where it was not an hour ago: the caller is authenticated, so the
     * request is your own backend speaking, not a browser. It is what keeps every
     * tenant that predates a permission model working exactly as before.
     */
    let wireRole: WireRole | undefined = requested;
    if (ctx.permissions) {
      const model = await ctx.permissions.loadPermissions(tenantId);
      if (model) {
        if (!identity) return json(res, 400, { error: "identity required for this workspace" });
        const manageRole = effectiveRole(
          model.assignments,
          { workspace: tenantId, project: parseRoomId(room)?.projectId ?? "" },
          { id: identity, groups: groupsOf(model, identity) },
        );
        if (!manageRole) return json(res, 403, { error: "not a member of this workspace" });
        wireRole = serverRole(manageRole);
      }
    }

    const seats = ctx.tenants.capacityOf(tenantId);
    if (seats <= 0) return json(res, 402, { error: "no active hosted subscription for tenant" });

    const node = ctx.pool.route(room);
    if (!node) return json(res, 503, { error: "no session-server available" });

    const exp = Date.now() + ctx.config.ticketTtlMs;
    /**
     * ⚠ **Historical note, kept because the reasoning still applies to the
     * fallback path above.** Until 2026-07-30 the role came from the request on
     * every path, unauthenticated:
     * `amalgative_manage` §16.4 makes it decide whether this connection costs a
     * seat, so a client naming its own role is a client choosing its own price —
     * which would normally be indefensible.
     *
     * What makes it survivable for now is that **the role that decides the price
     * is the same role that decides the rights**: `ws-host` sets `canWriteOps`
     * from it, so a client that declares `viewer` to avoid being metered gets a
     * read-only connection, which is precisely the thing it was trying to obtain
     * for free. Under-declaring costs you the access.
     *
     * ⚠ **That self-enforcement holds only while role ⇒ rights stays true on
     * EVERY surface**, which is why it was never a resting place. It is no longer
     * load-bearing: the endpoint is authenticated and the role is resolved from
     * the permission store whenever the workspace has one. `docs/hosting.md` §2.8.
     *
     * ⚠ `identity` rides in the claims so the SESSION SERVER can resolve this
     * reader's `Grant` without a second round trip to the control plane — the
     * ticket is already signed, so the identity in it is one the CP vouched for.
     */
    const ticket = issueTicket(ctx.config.ticketSecret, {
      room,
      tenantId,
      seatKey,
      seats,
      exp,
      ...(wireRole ? { role: wireRole } : {}),
      ...(identity ? { identity } : {}),
    });
    // Hand back the tenant's current quota so the client can show usage + an
    // upgrade nudge as it approaches the storage limit.
    return json(res, 200, { sessionUrl: node.url, ticket, expiresAt: exp, seats, usage: ctx.tenants.quotaOf(tenantId) });
  }

  // Client "Settings ▸ License" submits a key here to validate it online (the
  // client ALSO verifies offline with the bundled public key — this endpoint is
  // for a "check my license" affordance + hosted activation).
  if (req.method === "POST" && path === "/license/verify") {
    if (!ctx.config.licensePubKey) return json(res, 501, { error: "license verification not configured" });
    const body = (await readJson(req)) as { key?: string } | null;
    if (!body?.key) return json(res, 400, { error: "key required" });
    const result = verifyLicense(body.key, createPublicKey(ctx.config.licensePubKey));
    if (!result.ok || !result.entitlement) return json(res, 200, { ok: false, reason: result.reason });
    const e = result.entitlement;
    return json(res, 200, {
      ok: true,
      active: isActive(e) || e.tier === "license",
      entitlement: { tier: e.tier, holder: e.holder, subject: e.subject, seats: e.seats, exp: e.exp, licenseClass: e.licenseClass },
    });
  }

  // The "Buy license" button hits this to get a checkout URL. STUB: returns a
  // deep link with the product preselected; real impl creates a Stripe Checkout
  // Session and returns session.url. TODO(stripe).
  if (req.method === "POST" && path === "/billing/checkout") {
    const body = (await readJson(req)) as { priceKey?: string; email?: string; seats?: number } | null;
    const priceKey = body?.priceKey ?? "amed_license_onetime";
    const params = new URLSearchParams({ price: priceKey });
    if (body?.email) params.set("email", body.email);
    if (body?.seats) params.set("seats", String(body.seats));
    return json(res, 200, {
      url: `${ctx.config.checkoutBaseUrl}?${params.toString()}`,
      prices: PRICES,
    });
  }

  // Stripe webhook (STUBBED verification) → keep tenant seats current.
  if (req.method === "POST" && path === "/billing/webhook") {
    const raw = await readRaw(req);
    const sig = req.headers["stripe-signature"] as string | undefined;
    if (!billing.verifySignature(raw, sig)) return json(res, 400, { error: "bad signature" });
    let evt: billing.StripeEventLike;
    try {
      evt = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: "bad json" });
    }
    const ent = billing.applyEvent(ctx.entitlements, evt);
    const customer = evt.data.object.customer;
    if (ent) {
      ctx.tenants.upsert({ id: customer, subject: ent.subject, seats: ent.seats, exp: ent.exp });
    } else {
      ctx.tenants.remove(customer); // subscription deleted
    }
    return json(res, 200, { ok: true });
  }

  json(res, 404, { error: "not found" });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
}

function readRaw(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });
}
async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return null;
  }
}

/**
 * ⚠⚠ **`fileURLToPath`, never `` `file://${process.argv[1]}` ``.** `import.meta.url`
 * is a URL and is percent-ENCODED; `process.argv[1]` is a plain filesystem path and
 * is not. For a checkout at `~/Dev/Amalgative Server/` the two read
 * `…/Amalgative%20Server/…` and `…/Amalgative Server/…`, the comparison is FALSE,
 * and this module decides it was imported when it was in fact run.
 *
 * ⛔ **The failure is silent and the exit code is 0.** Nothing starts, nothing
 * listens, nothing is logged, and `npm run control-plane` returns success having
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
  startControlPlane(loadConfig())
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
