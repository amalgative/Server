/**
 * ⚠⚠⚠ **THE GRANT PATH, RUN END TO END — the last untested cloud surface.**
 *
 * `CloudStore implements RoomStore, PermissionStore` and `PgPermissionStore` have
 * both run on a live node against a real Postgres (2026-09-10), and **no grant had
 * ever been resolved.** The `welcome` captured under a real store and under the
 * fakes was byte-identical with `grant` absent from both — which was read at the
 * time as reassuring, and was really a statement about an EMPTY PERMISSIONS TABLE.
 * With no row for the tenant, `loadPermissions` answers `null`, `sheetGrantFor`
 * returns `null`, and every reader lands on `DENY_ALL`. **A store that resolves
 * nothing and a store that is not there produce the same frame.**
 *
 * ▶ So this file writes a ROW and connects a reader the model names. Measured
 * 2026-09-11 on the Linux host against Postgres 16 on 55432, and asserted here
 * over the fakes so every host runs the same narrative:
 *
 *     reader                          role     rows        columns     editable    roster
 *     ann, BEFORE any row             viewer   some[]      some[]      some[]      false   ← DENY_ALL
 *     ann, editor assignment          editor   ALL         ALL         ALL         true
 *     vic, viewer assignment          viewer   ALL         ALL         some[]      true    ← narrowed
 *     bob, named by nobody            viewer   some[]      some[]      some[]      false   ← DENY_ALL
 *
 * ⚠ **`vic` is the narrowing that is visible on cloud**, and it is not cosmetic:
 * `makeGrant` drops the editable columns a non-writing role was handed, so a viewer
 * ends up able to see the sheet and write none of it. `ws-host` gates every sheet
 * write on `roleCanWrite(room.sheetGrantOf(conn.id).role)`.
 *
 * ⚠⚠ **The wire-visible half matters more than the internal one.** `Room.sheetGrantOf`
 * is a method; what a client actually receives is `welcome.snapshot.sheet`, which
 * `ws-host` includes ONLY when `auth.grant` exists. That key appearing is the whole
 * observable difference a permission row makes, and it is asserted below.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  WorkspacePermissionsSchema,
  resolveGrant,
  type ServerMsg,
} from "@amalgative/protocol";
import { CloudStore, FakePg, FakeRedis, FakeS3, PgPermissionStore, type PgQuery } from "@amalgative/storage";
import { issueTicket } from "@amalgative/licensing";
import { startSessionServer } from "../src/server.ts";
import type { SessionConfig } from "../src/config.ts";

const SECRET = "grant-test-secret";
const ROOM = "doc:grant/sheet";
const TENANT = "acme";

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

/**
 * The model under test. ⚠ **`op: "equals"`, and the op is load-bearing** — see
 * `SHAREABLE_OPS`. Writing this filter with `op: "is"` makes `viewIsShareable`
 * refuse the view, `sub` resolves to nothing on BOTH sides, and the asymmetry test
 * below reports NO DIFFERENCE while looking exactly like a pass. That happened
 * while this file was being measured; it is the `CLAUDE.md` rule about a mutation
 * that misses the path under test, met on a fixture rather than on a mutation.
 */
function model() {
  return WorkspacePermissionsSchema.parse({
    workspaceId: TENANT,
    assignments: [
      { id: "perm_ann", principal: { kind: "user", id: "ann" }, role: "editor", scope: "workspace" },
      { id: "perm_vic", principal: { kind: "user", id: "vic" }, role: "viewer", scope: "workspace" },
    ],
    dynamicViews: [
      {
        id: "view_sub",
        name: "Subcontractor",
        principals: [{ kind: "user", id: "sub" }],
        rows: { combinator: "and", conditions: [{ columnId: "contractor", op: "equals", value: "sub" }] },
        columnIds: ["task", "finish"],
        editableColumnIds: ["finish"],
      },
    ],
  });
}

/** A five-row sheet; `sub` is the contractor on two of them. */
const SHEET = {
  rowIds: ["r1", "r2", "r3", "r4", "r5"],
  cells: [
    { rowId: "r1", columnId: "contractor", value: "sub" },
    { rowId: "r2", columnId: "contractor", value: "other" },
    { rowId: "r3", columnId: "contractor", value: "sub" },
    { rowId: "r4", columnId: "contractor", value: "other" },
    { rowId: "r5", columnId: "contractor", value: "other" },
  ],
};

const ids = (a: { kind: string; ids?: ReadonlySet<string> }) =>
  a.kind === "all" ? "ALL" : `some[${[...(a.ids ?? [])].sort().join(",")}]`;

/** Every socket this file opened — a thrown assertion must FAIL, not hang. */
const opened: WebSocket[] = [];

function connect(url: string, ticket: string, clientId: string): Promise<ServerMsg> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    opened.push(ws);
    ws.once("error", reject);
    ws.once("open", () =>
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
      ),
    );
    ws.once("message", (d) => resolve(JSON.parse(d.toString()) as ServerMsg));
  });
}

function ticketFor(identity: string, role: string) {
  return issueTicket(SECRET, {
    room: ROOM,
    tenantId: TENANT,
    seatKey: `seat-${identity}`,
    seats: 20,
    role,
    identity,
    exp: Date.now() + 3600e3,
  } as never);
}

test("⚠⚠ a permission row turns DENY_ALL into a real grant, and the welcome says so", async () => {
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();

  const session = await startSessionServer(sessionCfg(0), { store });
  const url = `ws://127.0.0.1:${session.port}`;
  try {
    // ── The control, and it runs FIRST so the empty case cannot be arranged away.
    // ⚠ `ann` is a name the model WILL contain. Using the same identity on both
    // sides of the write is what makes this a before/after and not two readers.
    assert.equal(await store.loadPermissions(TENANT), null, "the table must start empty for this to mean anything");
    const wBefore = (await connect(url, ticketFor("ann", "editor"), "cA")) as {
      t: string;
      snapshot: Record<string, unknown>;
    };
    assert.equal(wBefore.t, "welcome");
    const room = await session.manager.get(ROOM);
    const before = room.sheetGrantOf("cA");
    assert.equal(before.role, "viewer");
    assert.equal(ids(before.rows), "some[]", "a reader with no authored model must see NOTHING");
    assert.equal(before.seesRoster, false);
    assert.ok(!("sheet" in wBefore.snapshot), "no grant, so the welcome carries no sheet");

    // ── Write ONE row.
    await store.savePermissions(model());
    const loaded = await store.loadPermissions(TENANT);
    assert.ok(loaded, "the model did not come back out of the store");
    // ⚠ Size before content: an empty assignment list would satisfy every `find`
    // below by vacuity and this whole file would pass over a model granting nobody.
    assert.equal(loaded.assignments.length, 2);
    assert.equal(loaded.dynamicViews.length, 1);

    // ── The SAME reader, after.
    const wAfter = (await connect(url, ticketFor("ann", "editor"), "cB")) as {
      t: string;
      snapshot: Record<string, unknown>;
    };
    const ann = room.sheetGrantOf("cB");
    assert.equal(ann.role, "editor", "an assigned member got no grant from a real store");
    assert.equal(ids(ann.rows), "ALL");
    assert.equal(ids(ann.columns), "ALL");
    assert.equal(ann.seesRoster, true);
    assert.ok("sheet" in wAfter.snapshot, "the grant never reached the WIRE — welcome.snapshot has no sheet");

    // ── The narrowing that is visible on cloud: a viewer sees the sheet and
    // writes none of it. ⚠ `makeGrant` drops what a non-writing role was handed.
    await connect(url, ticketFor("vic", "viewer"), "cC");
    const vic = room.sheetGrantOf("cC");
    assert.equal(vic.role, "viewer");
    assert.equal(ids(vic.rows), "ALL", "a viewer who is a MEMBER still sees the rows");
    assert.equal(ids(vic.editableColumns), "some[]", "a viewer was handed writable columns");
    assert.equal(vic.seesRoster, true);

    // ── The control that stops the above meaning "everybody gets in": a reader
    // the model does not name is DENY_ALL even though the model exists.
    const wBob = (await connect(url, ticketFor("bob", "editor"), "cD")) as {
      t: string;
      snapshot: Record<string, unknown>;
    };
    const bob = room.sheetGrantOf("cD");
    assert.equal(ids(bob.rows), "some[]", "an unnamed reader was granted rows");
    assert.equal(bob.seesRoster, false);
    assert.ok(!("sheet" in wBob.snapshot), "an unnamed reader was sent a sheet");

    // ── And a ticket with no identity at all resolves to nothing rather than
    // to whatever the tenant's model happens to say.
    await connect(url, ticketFor("", "editor"), "cE");
    assert.equal(ids(room.sheetGrantOf("cE").rows), "some[]");
  } finally {
    for (const ws of opened) ws.terminate();
    opened.length = 0;
    await session.close();
  }
});

/**
 * §14.2 dynamic-view parity on cloud: `cloud-session-server` resolves dynamic views
 * against the live room's sheet state (`room.sheetStateForHost(tenantId)`), matching
 * self-hosted while keeping non-member viewers off paid seats.
 */
test("cloud resolves §14.2 dynamic-view recipients against the live room sheet without claiming a seat", async () => {
  const store = new CloudStore({ pg: new FakePg(), redis: new FakeRedis(), s3: new FakeS3() });
  await store.migrate();
  await store.savePermissions(model());

  const session = await startSessionServer(sessionCfg(0), { store });
  const url = `ws://127.0.0.1:${session.port}`;
  try {
    // Seed the room with the 5 rows and contractor cells as Ann.
    const room = await session.manager.get(ROOM);
    room.setDerivedColumns(TENANT, []);
    const annGrant = resolveGrant({ model: model(), path: { workspace: TENANT }, reader: { id: "ann" }, sheet: SHEET })!;
    room.applySheetOps(
      "seed",
      [
        ...SHEET.rowIds.map((rowId, idx) => ({
          kind: "row" as const,
          sheetId: TENANT,
          rowId,
          parentId: null,
          order: `a${idx}`,
          ts: idx + 1,
          author: "ann",
        })),
        ...SHEET.cells.map((c, idx) => ({
          kind: "cell" as const,
          sheetId: TENANT,
          rowId: c.rowId,
          columnId: c.columnId,
          value: c.value,
          ts: 20 + idx,
          author: "ann",
        })),
      ],
      annGrant,
      "ann",
    );

    // Connect Sub (who holds ONLY the dynamic view, with viewer seat exemption).
    const welcomeSub = (await connect(url, ticketFor("sub", "viewer"), "cSub")) as {
      t: string;
      members: unknown[];
      snapshot: { sheet?: Record<string, { rows: { rowId: string }[] }> };
    };
    assert.equal(welcomeSub.t, "welcome");

    const subGrant = room.sheetGrantOf("cSub");
    assert.equal(ids(subGrant.rows), "some[r1,r3]", "cloud resolved dynamic view to Sub's two rows");
    assert.equal(ids(subGrant.columns), "some[finish,task]");
    assert.equal(ids(subGrant.editableColumns), "some[finish]");
    assert.equal(subGrant.seesRoster, false, "dynamic view recipient never sees team roster");
    assert.equal(welcomeSub.members.length, 1, "welcome roster narrowed to self alone");
    assert.deepEqual(
      welcomeSub.snapshot.sheet?.[TENANT]?.rows.map((r) => r.rowId).sort(),
      ["r1", "r3"],
    );
  } finally {
    for (const ws of opened) ws.terminate();
    opened.length = 0;
    await session.close();
  }
});

/**
 * ⚠ **The same round trip through a REAL Postgres.** Skipped without `DATABASE_URL`,
 * and the skip names exactly what to run — a skip that cannot say where it looked is
 * a skip nobody ever fixes.
 *
 *   podman run -d --name amed-pg -e POSTGRES_PASSWORD=amed -e POSTGRES_USER=amed \
 *     -e POSTGRES_DB=amed -p 55432:5432 docker.io/library/postgres:16
 *   npm install --no-save --no-package-lock pg
 *   DATABASE_URL=postgres://amed:amed@127.0.0.1:55432/amed npm test
 *
 * ⚠ It asserts the JSONB round trip and the RESOLUTION, not just the write: a
 * driver that returned the model as TEXT instead of an object is an ordinary
 * difference between poolers, and `PgPermissionStore` handles both — which is
 * exactly the kind of branch that is never taken by a fake.
 */
test(
  "⚠ the model survives a real Postgres and still resolves — run with DATABASE_URL",
  { skip: process.env.DATABASE_URL ? false : "no DATABASE_URL — see this test's comment for the two commands" },
  async () => {
    const pgSpec = "pg";
    const mod = (await import(pgSpec)) as unknown as {
      Pool: new (o: unknown) => { query(s: string, p?: unknown[]): Promise<{ rows: unknown[] }>; end(): Promise<void> };
    };
    const pool = new mod.Pool({ connectionString: process.env.DATABASE_URL });
    try {
      const pg: PgQuery = { query: (s, p) => pool.query(s, p) as Promise<{ rows: never[] }> };
      const store = new PgPermissionStore(pg);
      await store.migrate();
      // ⚠ Idempotent by contract — run it twice rather than trusting the word.
      await store.migrate();

      const workspace = `amed_test_${process.pid}`;
      await pg.query("DELETE FROM workspace_permissions WHERE workspace_id = $1", [workspace]);
      assert.equal(await store.loadPermissions(workspace), null, "a workspace with no row must load as null");

      const m = { ...model(), workspaceId: workspace };
      await store.savePermissions(m);
      const { rows } = await pg.query("SELECT workspace_id FROM workspace_permissions WHERE workspace_id = $1", [
        workspace,
      ]);
      assert.equal(rows.length, 1, "the row is not in the database");

      const back = await store.loadPermissions(workspace);
      assert.ok(back, "the model did not survive the JSONB round trip");
      assert.equal(back.assignments.length, 2);
      assert.equal(back.dynamicViews.length, 1);

      // ⚠ The point of the test: a grant resolved from bytes that went through
      // Postgres, not from an object that never left the process.
      const g = resolveGrant({ model: back, path: { workspace }, reader: { id: "ann" } });
      assert.equal(g?.role, "editor");
      assert.equal(ids(g!.rows), "ALL");
      assert.equal(resolveGrant({ model: back, path: { workspace }, reader: { id: "bob" } }), null);

      await pg.query("DELETE FROM workspace_permissions WHERE workspace_id = $1", [workspace]);
    } finally {
      await pool.end();
    }
  },
);
