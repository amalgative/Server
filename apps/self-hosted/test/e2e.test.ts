/**
 * End-to-end test for the self-hosted server over real WebSockets:
 *   - a trial license is refused at boot; a valid license boots;
 *   - two clients in a room see each other's ops (fan-out), not their own;
 *   - a client that drops and reconnects with `since` gets the gap as a delta.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type ClientMsg, type ServerMsg, type MarkupOp, type Markup } from "@amalgative/protocol";
import { devKeyPair, mint } from "@amalgative/licensing";
import { startSelfHostedServer } from "../src/server.ts";
import { join } from "node:path";
import { SqliteStore } from "@amalgative/storage";
import { WorkspacePermissionsSchema } from "@amalgative/protocol";
import { resolveBootLicense, LicenseError } from "../src/license.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const baseConfig: SelfHostedConfig = {
  host: "127.0.0.1",
  port: 0,
  dataDir: "",
  licenseKey: undefined,
  licensePubKey: undefined,
  dev: true,
  joinCode: "",
  adminToken: "",
  maxRooms: 0,
  maxMembersPerRoom: 50,
  tlsCertPath: undefined,
  tlsKeyPath: undefined,
  allowlistOnly: false,
  workspaceId: "wsp_test",
};

function tmpDir(tag: string): string {
  return `${process.env.TMPDIR ?? "/tmp"}/amed-e2e-${tag}-${process.pid}`;
}

// ── a minimal editor-side client for the test ───────────────────────────────
class TestClient {
  private ws: WebSocket;
  private queue: ServerMsg[] = [];
  private waiters: ((m: ServerMsg) => void)[] = [];
  lastClock = 0;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMsg;
      if ("clock" in msg && typeof msg.clock === "number") this.lastClock = msg.clock;
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    });
  }
  async open(): Promise<void> {
    if (this.ws.readyState === this.ws.OPEN) return;
    await new Promise<void>((res, rej) => {
      this.ws.once("open", () => res());
      this.ws.once("error", rej);
    });
  }
  send(msg: ClientMsg): void {
    this.ws.send(JSON.stringify(msg));
  }
  next(timeoutMs = 1500): Promise<ServerMsg> {
    const q = this.queue.shift();
    if (q) return Promise.resolve(q);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for server msg")), timeoutMs);
      this.waiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  }
  /** Wait for the next `op` broadcast specifically (skip presence frames). */
  async nextOp(timeoutMs = 1500): Promise<Extract<ServerMsg, { t: "op" }>> {
    return this.nextOf("op", timeoutMs) as Promise<Extract<ServerMsg, { t: "op" }>>;
  }
  /** Wait for the next frame of a given type (skipping others, e.g. presence). */
  async nextOf(t: ServerMsg["t"], timeoutMs = 1500): Promise<ServerMsg> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.next(Math.max(1, deadline - Date.now()));
      if (m.t === t) return m;
    }
  }
  hello(room: string, clientId: string, opts: { since?: number; identity?: string } = {}): void {
    this.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room,
      clientId,
      token: "",
      presence: { name: clientId, color: "#0a0" },
      ...(opts.since !== undefined ? { since: opts.since } : {}),
      ...(opts.identity !== undefined ? { identity: opts.identity } : {}),
    });
  }
  close(): void {
    this.ws.close();
  }
}

const putOp = (id: string, author: string, ts: number): MarkupOp => ({
  kind: "put",
  docId: "d1",
  ts,
  author,
  markup: {
    id,
    type: "rectangle",
    page: 0,
    layerId: null,
    strokeColor: "#000",
    strokeWidth: 1,
    strokeOpacity: 1,
    fillColor: null,
    fillOpacity: 1,
    lineStyle: "solid",
    author,
    createdAt: ts,
    subject: "Rect",
    x: 0,
    y: 0,
    width: 5,
    height: 5,
  } as Markup,
});

test("open-source boot: no license key required", () => {
  const ent = resolveBootLicense({ ...baseConfig, dev: false, licensePubKey: undefined, licenseKey: undefined });
  assert.equal(ent.tier, "license");
  assert.equal(ent.exp, null);
});

test("two clients sync ops through a room; reconnect replays the gap", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("sync") });
  const room = "doc:proj1/d1";
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    await a.open();
    await b.open();
    a.hello(room, "A");
    b.hello(room, "B");
    assert.equal((await a.next()).t, "welcome");
    assert.equal((await b.next()).t, "welcome");

    // A draws → B receives the op, A does not get it echoed.
    a.send({ t: "op", ops: [putOp("m1", "A", 1)] });
    const opAtB = await b.nextOp();
    assert.equal(opAtB.from, "A");
    assert.equal(opAtB.ops[0]?.kind, "put");
    const bClockAfterM1 = b.lastClock;

    // B disconnects; A keeps drawing while B is away.
    b.close();
    await new Promise((r) => setTimeout(r, 50));
    a.send({ t: "op", ops: [putOp("m2", "A", 2)] });
    a.send({ t: "op", ops: [putOp("m3", "A", 3)] });
    await new Promise((r) => setTimeout(r, 50));

    // B reconnects with the clock it last saw → gets a delta, not a full welcome.
    const b2 = new TestClient(server.url);
    await b2.open();
    b2.hello(room, "B", { since: bClockAfterM1 });
    const delta = await b2.next();
    assert.equal(delta.t, "op", "reconnect with since yields a delta");
    if (delta.t === "op") {
      const ids = delta.ops.map((o) => (o.kind === "put" ? o.markup.id : o.kind));
      assert.deepEqual(ids, ["m2", "m3"], "only the missed ops are replayed");
    }
    a.close();
    b2.close();
  } finally {
    await server.close();
  }
});

test("read-only role can't write; an oversized op batch is rejected", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("roles"), adminToken: "adm" });
  const httpBase = `http://127.0.0.1:${server.port}`;
  const room = "doc:p/d1";
  try {
    // Register a viewer (read-only) member.
    await fetch(`${httpBase}/admin/members`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer adm" },
      body: JSON.stringify({ id: "viewer@x", role: "viewer" }),
    });

    const v = new TestClient(server.url);
    await v.open();
    v.hello(room, "vc", { identity: "viewer@x" });
    assert.equal((await v.nextOf("welcome")).t, "welcome");
    v.send({ t: "op", ops: [putOp("m1", "vc", 1)] });
    const err = await v.nextOf("error");
    assert.equal(err.t === "error" && err.code, "unauthorized", "viewer op is refused");

    // An editor (unknown identity → default editor) can write, but not a huge batch.
    const e = new TestClient(server.url);
    await e.open();
    e.hello(room, "ed", { identity: "editor@x" });
    assert.equal((await e.nextOf("welcome")).t, "welcome");
    const big = Array.from({ length: 501 }, (_, i) => putOp("b" + i, "ed", i + 1));
    e.send({ t: "op", ops: big });
    const be = await e.nextOf("error");
    assert.equal(be.t === "error" && be.code, "bad_message", "over-max batch is rejected");

    v.close();
    e.close();
  } finally {
    await server.close();
  }
});

test("⚠ a workspace member's sheet GRANT reaches the room — D15(i), end to end", async () => {
  // ⚠ **The call-site test.** `resolveGrant` and the store are unit-tested next
  // door; this is the only thing that says the authorizer reaches for them and that
  // what it produces survives the trip into `Room`. Three of the four bugs this
  // family found last session sat under a passing test of a correct component that
  // nothing called.
  const dataDir = tmpDir("grant");
  const server = await startSelfHostedServer({ ...baseConfig, dataDir, workspaceId: "wsp_acme" });
  const room = "project:p1";
  // ⚠ Declared out here and closed in the `finally`. A thrown assertion that skips
  // a socket teardown hangs the whole FILE with no output — `server.close()` waits
  // for connections to drain and an upgraded WebSocket never drains. This test hit
  // exactly that while being written, which is why the note is on the fixture
  // rather than in the commit message.
  const clients: TestClient[] = [];
  try {
    // Author the model the way Manage would, straight into the store this server
    // already owns — there is no admin API for it yet (`docs/hosting.md` §4a).
    const store = new SqliteStore(join(dataDir, "rooms.db"));
    await store.savePermissions(
      WorkspacePermissionsSchema.parse({
        workspaceId: "wsp_acme",
        assignments: [
          { id: "perm_1", principal: { kind: "user", id: "ann@x" }, role: "editor", scope: "workspace" },
        ],
      }),
    );
    await store.close();

    const ann = new TestClient(server.url);
    clients.push(ann);
    await ann.open();
    ann.hello(room, "ann-c", { identity: "ann@x" });
    assert.equal((await ann.nextOf("welcome")).t, "welcome");

    const live = await server.manager.get(room);
    const grant = live.sheetGrantOf("ann-c");
    assert.equal(grant.role, "editor");
    assert.equal(grant.rows.kind, "all");
    // ⚠ `all`, not a list. The server has never known a sheet's columns, which is
    // why `editableColumns` became an `Allow`.
    assert.equal(grant.editableColumns.kind, "all");
    assert.equal(grant.seesRoster, true, "a member must see the team (§14.2)");

    // ⚠ The control, and the half that matters more: somebody the workspace has
    // NOT named is admitted by the room code and gets NOTHING. A test that only
    // checked the member would pass over an authorizer that granted everyone.
    const mallory = new TestClient(server.url);
    clients.push(mallory);
    await mallory.open();
    mallory.hello(room, "mal-c", { identity: "mallory@x" });
    assert.equal((await mallory.nextOf("welcome")).t, "welcome");
    // ⚠ **Assert what they can SEE, not that a grant is absent.** The first draft
    // expected `undefined` and failed — `sheetGrantOf` returns `DENY_ALL` for a
    // client it has no grant for, which is the safe answer and the better API.
    // Suspect the probe before the code: the member half of this test had already
    // passed, so the wiring was right and the expectation was not.
    const denied = live.sheetGrantOf("mal-c");
    assert.deepEqual(denied.rows, { kind: "some", ids: new Set() }, "a non-member could see rows");
    assert.deepEqual(denied.columns, { kind: "some", ids: new Set() });
    assert.equal(denied.seesRoster, false, "a non-member was handed the guest list");

  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠ §14.2 — a dynamic-view recipient gets THEIR rows and nobody else's, end to end", async () => {
  // ⚠ **The headline feature of §14.2**: twenty subcontractors updating a programme
  // none of them is licensed for. Until 2026-07-30 a view granted nobody anything,
  // because the server had no evaluator; this drives the whole path — model in the
  // store, rows in the room, the filter resolved by the HOST, the grant reaching the
  // room — against a real server.
  const dataDir = tmpDir("dynview");
  const server = await startSelfHostedServer({ ...baseConfig, dataDir, workspaceId: "wsp_acme" });
  const room = "project:p9";
  const clients: TestClient[] = [];
  try {
    const store = new SqliteStore(join(dataDir, "rooms.db"));
    await store.savePermissions(
      WorkspacePermissionsSchema.parse({
        workspaceId: "wsp_acme",
        assignments: [
          { id: "perm_1", principal: { kind: "user", id: "ann@x" }, role: "editor", scope: "workspace" },
        ],
        dynamicViews: [
          {
            id: "dyn_1",
            name: "Sam's work",
            rows: { combinator: "and", conditions: [{ columnId: "col_contractor", op: "equals", value: "Sam Ltd" }] },
            columnIds: ["col_name"],
            editableColumnIds: [],
            principals: [{ kind: "user", id: "sam@x" }],
          },
        ],
      }),
    );
    await store.close();

    // Ann is a member; she puts two rows in the room, one of them Sam's.
    const ann = new TestClient(server.url);
    clients.push(ann);
    await ann.open();
    ann.hello(room, "ann-c", { identity: "ann@x" });
    await ann.nextOf("welcome");
    ann.send({ t: "sheetColumns", sheetId: "wsp_acme", derivedColumnIds: [] });
    ann.send({
      t: "sheetOp",
      ops: [
        { kind: "row", sheetId: "wsp_acme", rowId: "r_sam", parentId: null, order: "n", ts: 1, author: "ann" },
        { kind: "row", sheetId: "wsp_acme", rowId: "r_other", parentId: null, order: "t", ts: 2, author: "ann" },
        { kind: "cell", sheetId: "wsp_acme", rowId: "r_sam", columnId: "col_contractor", value: "Sam Ltd", ts: 3, author: "ann" },
        { kind: "cell", sheetId: "wsp_acme", rowId: "r_other", columnId: "col_contractor", value: "Other Ltd", ts: 4, author: "ann" },
      ],
    });
    await new Promise((r) => setTimeout(r, 120));

    // Sam holds only the view.
    const sam = new TestClient(server.url);
    clients.push(sam);
    await sam.open();
    sam.hello(room, "sam-c", { identity: "sam@x" });
    await sam.nextOf("welcome");

    const live = await server.manager.get(room);
    const grant = live.sheetGrantOf("sam-c");
    assert.deepEqual([...(grant.rows as { ids: ReadonlySet<string> }).ids], ["r_sam"], "the filter did not resolve to Sam's row alone");
    assert.deepEqual([...(grant.columns as { ids: ReadonlySet<string> }).ids], ["col_name"]);
    // ⚠ §14.2's fourth clause: a recipient never sees the other recipients.
    assert.equal(grant.seesRoster, false, "a view recipient was handed the guest list");

    // And Ann, a member, is unaffected by the view existing.
    assert.equal(live.sheetGrantOf("ann-c").rows.kind, "all");
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});
