/**
 * Control-plane quota flow: the route response surfaces a tenant's storage quota,
 * and the internal /usage/report endpoint accumulates usage until it's over the
 * plan limit (the signal the client turns into an "upgrade" nudge).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { startControlPlane } from "../src/server.ts";
import type { ControlPlaneConfig } from "../src/config.ts";
import { MemoryPermissionStore } from "@amalgative/storage";
import { WorkspacePermissionsSchema } from "@amalgative/protocol";

function cfg(port: number): ControlPlaneConfig {
  return {
    host: "127.0.0.1",
    port,
    ticketSecret: "sekret",
    ticketTtlMs: 60_000,
    seedSessionUrl: "ws://127.0.0.1:9999",
    stripeWebhookSecret: "",
    licensePubKey: undefined,
    checkoutBaseUrl: "https://buy",
    operatorToken: "",
    // ⚠ Empty: these fixtures inject their permission store directly, and a
    // `DATABASE_URL` here would make the CP try to dial a Postgres nobody is running.
    databaseUrl: "",
  };
}

async function routeUsage(cpUrl: string, tenantId: string) {
  const res = await fetch(`${cpUrl}/rooms/${encodeURIComponent("project:acme")}/route`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-secret": "sekret" },
    body: JSON.stringify({ tenantId, seatKey: "u1" }),
  });
  return res.json() as Promise<{ usage: { limitBytes: number; overLimit: boolean; warn: boolean } }>;
}

test("route surfaces quota; /usage/report accumulates to over-limit", async () => {
  const cp = await startControlPlane(cfg(0));
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });

    const r1 = await routeUsage(cp.url, "acme");
    assert.ok(r1.usage.limitBytes > 0, "a plan limit is reported");
    assert.equal(r1.usage.overLimit, false);

    // Report usage right up to the limit.
    const report = await fetch(`${cp.url}/usage/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "sekret" },
      body: JSON.stringify({ tenantId: "acme", deltaBytes: r1.usage.limitBytes }),
    });
    assert.equal(report.status, 200);

    const r2 = await routeUsage(cp.url, "acme");
    assert.equal(r2.usage.overLimit, true, "now over the storage limit");
    assert.equal(r2.usage.warn, true);

    // A wrong internal secret is rejected.
    const bad = await fetch(`${cp.url}/usage/report`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "nope" },
      body: JSON.stringify({ tenantId: "acme", deltaBytes: 1 }),
    });
    assert.equal(bad.status, 401);
  } finally {
    await cp.close();
  }
});

/**
 * ⚠ **Ticket issuance is server-to-server, and the role is RESOLVED** —
 * `amalgative_manage` `docs/hosting.md` §2.8, closed 2026-07-30.
 *
 * The endpoint used to sign whatever it was told by anyone who could reach it.
 * These tests exist in the direction that matters: not "can a legitimate backend
 * mint a ticket", but "can anybody else, and can a caller choose what it is worth".
 */

const ROUTE = `/rooms/${encodeURIComponent("project:acme")}/route`;

async function routeAs(cpUrl: string, body: unknown, secret?: string) {
  const res = await fetch(`${cpUrl}${ROUTE}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === undefined ? {} : { "x-internal-secret": secret }),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** The claims a ticket carries, read back without verifying — a test's privilege. */
function claimsOf(ticket: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(ticket.split(".")[0]!, "base64url").toString("utf8"));
}

test("⚠ an UNAUTHENTICATED caller can no longer mint a ticket", async () => {
  const cp = await startControlPlane(cfg(0));
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const anon = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1", role: "owner" });
    assert.equal(anon.status, 401, "an anonymous caller was issued a signed ticket");
    // The control: the same request WITH the secret works, so 401 is about the
    // caller and not about the body.
    const trusted = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1" }, "sekret");
    assert.equal(trusted.status, 200);
  } finally {
    await cp.close();
  }
});

test("a wrong secret is refused, not merely a missing one", async () => {
  const cp = await startControlPlane(cfg(0));
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const r = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1" }, "not-the-secret");
    assert.equal(r.status, 401);
  } finally {
    await cp.close();
  }
});

test("⚠ with a permission model, the role comes from the MODEL and not the request", async () => {
  const permissions = new MemoryPermissionStore();
  await permissions.savePermissions(
    WorkspacePermissionsSchema.parse({
      workspaceId: "acme",
      assignments: [
        { id: "perm_1", principal: { kind: "user", id: "ann" }, role: "viewer", scope: "workspace" },
      ],
    }),
  );
  const cp = await startControlPlane(cfg(0), { permissions });
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    // Ann asks to be an owner. The model says viewer, and the model wins — this is
    // the whole of §2.8: a caller no longer chooses what the connection is worth.
    const r = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1", identity: "ann", role: "owner" }, "sekret");
    assert.equal(r.status, 200);
    assert.equal(claimsOf(r.body.ticket as string).role, "viewer");
  } finally {
    await cp.close();
  }
});

test("⚠ a workspace WITH a model refuses an identity it does not name", async () => {
  const permissions = new MemoryPermissionStore();
  await permissions.savePermissions(
    WorkspacePermissionsSchema.parse({
      workspaceId: "acme",
      assignments: [
        { id: "perm_1", principal: { kind: "user", id: "ann" }, role: "editor", scope: "workspace" },
      ],
    }),
  );
  const cp = await startControlPlane(cfg(0), { permissions });
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const stranger = await routeAs(cp.url, { tenantId: "acme", seatKey: "u9", identity: "mallory" }, "sekret");
    assert.equal(stranger.status, 403, "a non-member was issued a ticket");
    // ⚠ And no identity at all is a 400 rather than a ticket — a workspace that
    // HAS a model must never issue one it could not resolve.
    const anon = await routeAs(cp.url, { tenantId: "acme", seatKey: "u9" }, "sekret");
    assert.equal(anon.status, 400);
  } finally {
    await cp.close();
  }
});

test("a tenant with NO model keeps behaving exactly as before", async () => {
  // The fallback, and it is defensible only because the caller is authenticated:
  // the request is your own backend speaking. Every tenant that predates a
  // permission model must keep working.
  const cp = await startControlPlane(cfg(0), { permissions: new MemoryPermissionStore() });
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const r = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1", role: "commenter" }, "sekret");
    assert.equal(r.status, 200);
    assert.equal(claimsOf(r.body.ticket as string).role, "commenter");
  } finally {
    await cp.close();
  }
});

test("the authenticated identity rides in the CLAIMS, for the session server to resolve a grant", async () => {
  const cp = await startControlPlane(cfg(0));
  try {
    cp.tenants.upsert({ id: "acme", subject: "Acme", seats: 2, exp: null, tier: "hosted-seat" });
    const r = await routeAs(cp.url, { tenantId: "acme", seatKey: "u1", identity: "ann" }, "sekret");
    assert.equal(claimsOf(r.body.ticket as string).identity, "ann");
  } finally {
    await cp.close();
  }
});
