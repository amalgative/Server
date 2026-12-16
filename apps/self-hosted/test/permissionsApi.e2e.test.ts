/**
 * The permission model over the wire — `docs/hosting.md` §4a, driven over real HTTP.
 *
 * ⚠ **The clause this closes has been open since 2026-07-28**: the store has been
 * reachable in-process only, which is why the permission end-to-end test authors a
 * model by opening the server's own sqlite file. A workspace's rules were authored
 * in Manage and enforced by a server with no way to receive them.
 *
 * ⚠⚠ **The direction is the thing being tested here.** What crosses this boundary is
 * the RULES; the answer never does. A route that resolved a named reader's grant
 * would be an enumeration oracle over exactly the rows §14.2 exists to withhold, and
 * the last test in this file asserts that no such route exists.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer, type ServerHandle } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-the-test";
const WORKSPACE = "wsp_the_server_is_this_one";

const baseConfig: SelfHostedConfig = {
  host: "127.0.0.1",
  port: 0,
  dataDir: "",
  licenseKey: undefined,
  licensePubKey: undefined,
  dev: true,
  joinCode: "",
  adminToken: ADMIN,
  maxRooms: 0,
  maxMembersPerRoom: 50,
  tlsCertPath: undefined,
  tlsKeyPath: undefined,
  allowlistOnly: false,
  workspaceId: WORKSPACE,
};

/** A model shaped exactly as Manage's panel would author it. */
const aModel = (over: Record<string, unknown> = {}) => ({
  workspaceId: WORKSPACE,
  assignments: [
    {
      id: "asg_1",
      principal: { kind: "user", id: "ann@example.test" },
      role: "editor",
      scope: "workspace",
      objectId: "",
    },
  ],
  groups: [],
  dynamicViews: [],
  ...over,
});

async function withServer(tag: string, fn: (h: { base: string; dir: string; server: ServerHandle }) => Promise<void>) {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/amed-perms-${tag}-${process.pid}`;
  rmSync(dir, { recursive: true, force: true });
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: dir });
  try {
    await fn({ base: `http://127.0.0.1:${server.port}`, dir, server });
  } finally {
    // ⚠ Teardown in a `finally` — a thrown assertion that skips it hangs the file
    // with no output at all, which is worse than a failure.
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const put = (base: string, body: unknown, token: string | null = ADMIN) =>
  fetch(`${base}/admin/permissions`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const get = (base: string, token: string | null = ADMIN) =>
  fetch(`${base}/admin/permissions`, { headers: token ? { authorization: `Bearer ${token}` } : {} });

test("a model can be written and read back — the control for everything below", async () => {
  await withServer("roundtrip", async ({ base }) => {
    const wrote = await put(base, aModel());
    // ⚠ The body is read ONCE. `await wrote.text()` inside the assertion message
    // consumes it even when the assertion passes, and `wrote.json()` below then
    // fails with "Body has already been read". **This is the second time this
    // session** — the same slip was written up in `publishedLinks.e2e.test.ts` an
    // hour earlier. A rule recorded is not a rule learned.
    if (wrote.status !== 200) assert.fail(`PUT failed: ${wrote.status} ${await wrote.text()}`);
    assert.deepEqual(await wrote.json(), {
      workspaceId: WORKSPACE,
      assignments: 1,
      groups: 0,
      dynamicViews: 0,
    });

    const read = (await (await get(base)).json()) as { workspaceId: string; model: { assignments: unknown[] } };
    assert.equal(read.workspaceId, WORKSPACE);
    assert.equal(read.model.assignments.length, 1);
  });
});

test("⚠ a workspace with nothing authored reads as NULL, never as an empty model", async () => {
  // `PermissionStore` documents why: null means "nothing is authored", which grants
  // NOBODY anything. An empty model would say the same thing here and a different
  // thing to anybody who later treats "no restrictions" as permissive.
  await withServer("empty", async ({ base }) => {
    const read = (await (await get(base)).json()) as { model: unknown };
    assert.equal(read.model, null);
  });
});

test("⚠⚠ the CLIENT does not get to name the workspace — the server stamps its own", async () => {
  // The same discipline that closed §2.8: a client naming its own role was a client
  // naming its own price, and a client naming the workspace is a client choosing
  // whose rules it is writing. The id is OVERWRITTEN rather than validated, so a
  // body aimed elsewhere lands here under this server's id or not at all.
  await withServer("stamp", async ({ base, dir }) => {
    const res = await put(base, aModel({ workspaceId: "wsp_somebody_elses_tenant" }));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { workspaceId: string }).workspaceId, WORKSPACE, "the client's workspace id was honoured");

    // And nothing was written under the id the client asked for.
    const store = new SqliteStore(join(dir, "rooms.db"));
    assert.equal(await store.loadPermissions("wsp_somebody_elses_tenant"), null, "a model landed in another workspace");
    assert.notEqual(await store.loadPermissions(WORKSPACE), null);
    await store.close();
  });
});

test("⚠ a model the schema refuses is REJECTED, and nothing is stored", async () => {
  await withServer("bad", async ({ base }) => {
    // An unknown role is the ordinary way a newer client meets an older server.
    const res = await put(base, aModel({ assignments: [{ ...aModel().assignments[0], role: "superuser" }] }));
    assert.equal(res.status, 400);
    // ⚠ Nothing partial landed — a half-applied permission model is the worst of
    // both, granting whatever survived the misreading.
    assert.equal(((await (await get(base)).json()) as { model: unknown }).model, null);
  });
});

test("⚠ the model is REPLACED whole, not merged", async () => {
  // `PermissionStore` documents this: a partial update needs a merge policy nobody
  // has specified, and the dangerous way to acquire one is by accident.
  await withServer("replace", async ({ base }) => {
    await put(base, aModel());
    await put(base, aModel({ assignments: [] }));
    const read = (await (await get(base)).json()) as { model: { assignments: unknown[] } };
    assert.equal(read.model.assignments.length, 0, "the removed assignment survived the write");
  });
});

test("⚠ both routes are ADMIN-gated — the model says who may see what", async () => {
  await withServer("auth", async ({ base }) => {
    assert.equal((await get(base, null)).status, 401);
    assert.equal((await put(base, aModel(), null)).status, 401);
    assert.equal((await get(base, "not-the-token")).status, 401);
    // And an unauthenticated write left nothing behind.
    assert.equal(((await (await get(base)).json()) as { model: unknown }).model, null);
  });
});

test("⚠ the write reaches the AUTHORIZER, not just the table", async () => {
  // ⚠ **A green store test says nothing about whether anything reads it.** The one
  // bug this whole surface exists to prevent is rules authored in one place and
  // enforced from another that cannot see them — so the check is that a model
  // written over HTTP is the model `authorize` resolves against, which is the
  // same file `sheetGrantFor` loads.
  await withServer("authorizer", async ({ base, dir }) => {
    await put(base, aModel());
    const store = new SqliteStore(join(dir, "rooms.db"));
    const loaded = await store.loadPermissions(WORKSPACE);
    await store.close();
    assert.ok(loaded, "authorize would resolve against nothing");
    assert.equal(loaded!.assignments[0]!.principal.id, "ann@example.test");
  });
});

test("⚠⚠ there is NO route that resolves a named reader's grant, and there must not be", async () => {
  // What crosses this boundary is the RULES; the answer never does. A route
  // answering "what would ann@example.test see" is an enumeration oracle over
  // exactly the rows §14.2 exists to withhold — and it is the shape somebody adds
  // for a convincing reason, so its absence is asserted rather than assumed.
  await withServer("no-oracle", async ({ base }) => {
    await put(base, aModel());
    for (const path of [
      "/admin/permissions/grant?reader=ann@example.test",
      "/admin/permissions/resolve",
      "/admin/grants",
    ]) {
      const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${ADMIN}` } });
      assert.equal(res.status, 404, `${path} answered ${res.status} — a grant oracle exists`);
    }
  });
});

test("⚠ a browser can reach it — the same preflight the publishing routes needed", async () => {
  // Manage's web shell is a first-class surface, and this route is a cross-origin
  // PUT carrying `Authorization`. Without the preflight it fails as `Failed to
  // fetch`, which is how the publishing half broke.
  await withServer("cors", async ({ base }) => {
    const pre = await fetch(`${base}/admin/permissions`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:1422",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    /**
     * ⚠⚠ **The METHOD, which is what this test missed the first time.** A
     * preflight that returns 204 with an origin and omits the method the browser
     * asked for is refused just as firmly as one that is not answered at all — and
     * it looks healthy from Node, where no preflight happens. The feature was dead
     * in the browser while this test was green.
     */
    assert.match(pre.headers.get("access-control-allow-methods") ?? "", /\bPUT\b/);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /authorization/i);
  });
});
