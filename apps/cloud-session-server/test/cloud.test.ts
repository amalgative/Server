/**
 * Cloud smoke test (no real infra): control-plane + session-server in-process
 * over the CloudStore fakes. Proves the full path —
 *   route (CP) → ticket → connect (session) → sync — and that per-tenant seat
 * metering blocks the (N+1)th concurrent seat over the plan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, WorkspacePermissionsSchema, type ServerMsg } from "@amalgative/protocol";
import { CloudStore, FakePg, FakeRedis, FakeS3 } from "@amalgative/storage";
import { startSessionServer } from "../src/server.ts";
import { startControlPlane } from "../../cloud-control-plane/src/server.ts";
import type { SessionConfig } from "../src/config.ts";
import type { ControlPlaneConfig } from "../../cloud-control-plane/src/config.ts";

const SECRET = "test-secret";
const ROOM = "project:acme";

function sessionCfg(port: number): SessionConfig {
  return {
    host: "127.0.0.1",
    port,
    publicUrl: `ws://127.0.0.1:${port}`,
    ticketSecret: SECRET,
    controlPlaneUrl: "",
    heartbeatMs: 0,
    databaseUrl: "",
    redisUrl: "",
    s3Bucket: "t",
    s3Endpoint: "",
    maxMembersPerRoom: 50,
  };
}
function cpCfg(port: number, sessionUrl: string): ControlPlaneConfig {
  return {
    host: "127.0.0.1",
    port,
    ticketSecret: SECRET,
    ticketTtlMs: 60_000,
    seedSessionUrl: sessionUrl,
    stripeWebhookSecret: "",
    // ⚠ These three were MISSING and nothing noticed: `apps/*/test` was outside
    // the typecheck's `include` until 2026-07-30, so this literal has never been
    // checked against `ControlPlaneConfig`. `npm test` could not catch it either —
    // Node strips types, it does not verify them.
    licensePubKey: undefined,
    checkoutBaseUrl: "",
    operatorToken: "",
    // ⚠ Empty: these fixtures inject their permission store directly, and a
    // `DATABASE_URL` here would make the CP try to dial a Postgres nobody is running.
    databaseUrl: "",
  };
}

interface Routed {
  sessionUrl: string;
  ticket: string;
}
async function routeRoom(
  cpUrl: string,
  tenantId: string,
  seatKey: string,
  role?: string,
): Promise<{ status: number; body: Partial<Routed> }> {
  const res = await fetch(`${cpUrl}/rooms/${encodeURIComponent(ROOM)}/route`, {
    method: "POST",
    // ⚠ Server-to-server since 2026-07-30 (`docs/hosting.md` §2.8): minting a
    // ticket needs the shared secret, because an unauthenticated caller could
    // otherwise name its own tenant, seat and role.
    headers: { "content-type": "application/json", "x-internal-secret": SECRET },
    body: JSON.stringify({ tenantId, seatKey, ...(role ? { role } : {}) }),
  });
  return { status: res.status, body: (await res.json()) as Partial<Routed> };
}

/** Connect, send hello with the ticket, resolve the first server frame. */
/**
 * Every socket this file opened, so teardown can close them all.
 *
 * ⚠ **A failed assertion must FAIL, not hang.** Sockets opened before the throw are
 * never closed by the assertion path, and an open connection keeps node's event loop
 * alive after the test ends — so the file times out with no output instead of
 * reporting which assertion went wrong. Cost a ten-minute mutation run to diagnose.
 */
const opened: WebSocket[] = [];

function connectAndHello(url: string, ticket: string, clientId: string): Promise<{ ws: WebSocket; first: ServerMsg }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    opened.push(ws);
    ws.once("error", reject);
    ws.once("open", () => {
      ws.send(
        JSON.stringify({
          t: "hello",
          protocol: PROTOCOL_VERSION,
          schemaVersion: SCHEMA_VERSION,
          room: ROOM,
          clientId,
          token: ticket,
          presence: { name: clientId, color: "#00f" },
        }),
      );
    });
    ws.once("message", (d) => resolve({ ws, first: JSON.parse(d.toString()) as ServerMsg }));
  });
}

test("cloud: route → ticket → connect → sync, and seat metering caps the tenant", async () => {
  // Session-server first, so we know its port for the CP's routing seed.
  const session = await startSessionServer(sessionCfg(0));
  const sessionUrl = `ws://127.0.0.1:${session.port}`;
  const cp = await startControlPlane(cpCfg(0, sessionUrl));

  try {
    // A tenant with exactly 2 paid seats (i.e. $10/user/mo × 2).
    cp.tenants.upsert({ id: "acme", subject: "acme@x.com", seats: 2, exp: null });

    // Unknown tenant can't route (no active subscription).
    const bad = await routeRoom(cp.url, "ghost", "u0");
    assert.equal(bad.status, 402);

    // Seat 1 + seat 2 route + connect fine.
    const r1 = await routeRoom(cp.url, "acme", "u1");
    assert.equal(r1.status, 200);
    assert.equal(r1.body.sessionUrl, sessionUrl);
    const c1 = await connectAndHello(r1.body.sessionUrl!, r1.body.ticket!, "u1");
    assert.equal(c1.first.t, "welcome");

    const r2 = await routeRoom(cp.url, "acme", "u2");
    const c2 = await connectAndHello(r2.body.sessionUrl!, r2.body.ticket!, "u2");
    assert.equal(c2.first.t, "welcome");

    // Seat 3 routes (CP only checks the plan is active) but the session-server's
    // meter rejects the 3rd concurrent seat over a 2-seat plan.
    const r3 = await routeRoom(cp.url, "acme", "u3");
    assert.equal(r3.status, 200, "CP still issues a ticket");
    const c3 = await connectAndHello(r3.body.sessionUrl!, r3.body.ticket!, "u3");
    assert.equal(c3.first.t, "error");
    if (c3.first.t === "error") assert.equal(c3.first.code, "seat_limit");
    c3.ws.close();

    // Freeing a seat re-opens capacity.
    c1.ws.close();
    await new Promise((r) => setTimeout(r, 60));
    const r3b = await routeRoom(cp.url, "acme", "u3");
    const c3b = await connectAndHello(r3b.body.sessionUrl!, r3b.body.ticket!, "u3");
    assert.equal(c3b.first.t, "welcome", "a released seat lets the next user in");

    // ─────────────────────────────────────────────────────────────────────
    // §16.4 — the plan is full, and a VIEWER still gets in
    // ─────────────────────────────────────────────────────────────────────
    //
    // ⚠ This is `amalgative_manage` §14.3's promise, end to end over a real
    // socket: "viewers and commenters are free". Before the role reached the
    // ticket, every connection was metered — so the twentieth subcontractor
    // opening a dynamic view was refused `seat_limit` because the firm's two
    // editors had filled the plan, which quietly deletes §14.2 and §14.3 from the
    // product without anybody editing the spec.
    const rv = await routeRoom(cp.url, "acme", "viewer-1", "viewer");
    assert.equal(rv.status, 200);
    const cv = await connectAndHello(rv.body.sessionUrl!, rv.body.ticket!, "viewer-1");
    assert.equal(cv.first.t, "welcome", "a viewer was refused a full plan — §14.3 is broken");

    const rc = await routeRoom(cp.url, "acme", "commenter-1", "commenter");
    const cc = await connectAndHello(rc.body.sessionUrl!, rc.body.ticket!, "commenter-1");
    assert.equal(cc.first.t, "welcome", "a commenter is free too");

    // ⚠ The control, and it is what makes the two above mean anything: an EDITOR
    // is still refused when the plan is full. A meter that admitted everybody
    // would pass the assertions above and stop charging anyone.
    const re = await routeRoom(cp.url, "acme", "editor-9", "editor");
    const ce = await connectAndHello(re.body.sessionUrl!, re.body.ticket!, "editor-9");
    assert.equal(ce.first.t, "error");
    if (ce.first.t === "error") assert.equal(ce.first.code, "seat_limit");

    // ⚠ And a free connection must not have consumed a seat on the way in.
    const rf = await routeRoom(cp.url, "acme", "editor-10", "editor");
    const cf = await connectAndHello(rf.body.sessionUrl!, rf.body.ticket!, "editor-10");
    assert.equal(cf.first.t, "error", "the viewer's connection took a paid seat");
    cv.ws.close();
    cc.ws.close();
    ce.ws.close();
    cf.ws.close();

    // ⚠ **One person, one seat key, two roles — and the free one must not release
    // the paid one.** A scheduler editing on a laptop while viewing a dashboard on
    // a phone connects twice under the same `seatKey`: once metered, once free.
    // The free connection never claimed a seat, so its `onClose` must not give one
    // back — otherwise closing the phone hands away the seat the laptop is using,
    // and the tenant silently exceeds its plan. A fresh tenant keeps the arithmetic
    // legible.
    cp.tenants.upsert({ id: "beta", subject: "beta@x.com", seats: 1, exp: null });
    const be = await routeRoom(cp.url, "beta", "same-person", "editor");
    const cbe = await connectAndHello(be.body.sessionUrl!, be.body.ticket!, "beta-editor");
    assert.equal(cbe.first.t, "welcome", "the one paid seat");

    const bv = await routeRoom(cp.url, "beta", "same-person", "viewer");
    const cbv = await connectAndHello(bv.body.sessionUrl!, bv.body.ticket!, "beta-viewer");
    assert.equal(cbv.first.t, "welcome", "…and the same person viewing, for free");

    cbv.ws.close(); // the phone drops
    await new Promise((r) => setTimeout(r, 60));

    const b2 = await routeRoom(cp.url, "beta", "someone-else", "editor");
    const cb2 = await connectAndHello(b2.body.sessionUrl!, b2.body.ticket!, "beta-other");
    assert.equal(cb2.first.t, "error", "closing a FREE connection released a PAID seat");
    if (cb2.first.t === "error") assert.equal(cb2.first.code, "seat_limit");

    c2.ws.close();
    c3b.ws.close();
  } finally {
    for (const ws of opened) ws.terminate();
    opened.length = 0;
    await cp.close();
    await session.close();
  }
});

test("⚠ a deployed node resolves a GRANT from its own store — cloud is no longer grant-less", async () => {
  // ⚠ Until 2026-07-30 `CloudStore` had no permissions table, so a real cloud node
  // resolved no grant at all and every sheet reader landed on `DENY_ALL` — safe, and
  // indistinguishable from a workspace that had authored nothing. This asserts the
  // node reaches for the store it already has.
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();
  await store.savePermissions(
    WorkspacePermissionsSchema.parse({
      workspaceId: "acme",
      assignments: [
        { id: "perm_1", principal: { kind: "user", id: "ann" }, role: "editor", scope: "workspace" },
      ],
    }),
  );

  const session = await startSessionServer(sessionCfg(0), { store });
  // ⚠ `session.url` is `config.publicUrl`, which a port-0 fixture cannot know in
  // advance — the real address is only settled once the listener is bound.
  const sessionUrl = `ws://127.0.0.1:${session.port}`;
  const cp = await startControlPlane(cpCfg(0, sessionUrl));
  const sockets: WebSocket[] = [];
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const routed = await fetch(`${cp.url}/rooms/${encodeURIComponent(ROOM)}/route`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": SECRET },
      body: JSON.stringify({ tenantId: "acme", seatKey: "u1", identity: "ann" }),
    });
    const { ticket } = (await routed.json()) as { ticket: string };

    // ⚠ Closed in the `finally`. A thrown assertion that skips a socket teardown
    // hangs the whole FILE — `close()` waits for connections to drain and an
    // upgraded WebSocket never does. This test hit exactly that while being written,
    // during the mutation that proves it can fail.
    const { ws: c } = await connectAndHello(sessionUrl, ticket, "c1");
    sockets.push(c);
    const room = await session.manager.get(ROOM);
    const grant = room.sheetGrantOf("c1");
    assert.equal(grant.role, "editor", "a member got no grant from a real node");
    assert.equal(grant.rows.kind, "all");
    assert.equal(grant.seesRoster, true);
  } finally {
    for (const ws of sockets) ws.close();
    await cp.close();
    await session.close();
  }
});
