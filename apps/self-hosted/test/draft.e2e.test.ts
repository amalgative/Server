/**
 * Draft's transport, over REAL WebSockets — `amalgative_draft` spec.md §18.5,
 * plan.md 7.2c.
 *
 * ⚠⚠ **This file exists because a tested `Room` method is not a feature.** The room
 * logic has its own unit tests; none of them proves a client can REACH it. That gap
 * has bitten this repo before — `Room.commentStateFor` was correct, narrowed
 * properly, tested from the day it was written, and **nothing ever called it**, so
 * every joiner saw an empty thread. The `ws-host` dispatch below is the route, and
 * these tests are the only thing that walks it.
 *
 * Everything here goes through the same socket a drafter's machine would use: the
 * host's frame dispatch, the role gate, the SQLite store, and a real restart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import {
  DRAFT_TAG_PATTERN,
  DRAFT_TRUNK,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  type ClientMsg,
  type DraftDelta,
  type ServerMsg,
} from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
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

const tmpDir = (tag: string) => `${process.env.TMPDIR ?? "/tmp"}/amed-draft-${tag}-${process.pid}`;

class TestClient {
  private ws: WebSocket;
  private queue: ServerMsg[] = [];
  private waiters: ((m: ServerMsg) => void)[] = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMsg;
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
  private next(timeoutMs: number): Promise<ServerMsg> {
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
  /** Wait for a frame of a given type, skipping presence and other noise. */
  async nextOf<T extends ServerMsg["t"]>(
    t: T,
    timeoutMs = 1500,
  ): Promise<Extract<ServerMsg, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.next(Math.max(1, deadline - Date.now()));
      if (m.t === t) return m as Extract<ServerMsg, { t: T }>;
    }
  }
  hello(room: string, clientId: string, identity?: string): void {
    this.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room,
      clientId,
      token: "",
      presence: { name: clientId, color: "#0a0" },
      ...(identity !== undefined ? { identity } : {}),
    });
  }
  close(): void {
    this.ws.close();
  }
}

/** A delta that moves one entity. The server never looks inside `after`. */
const delta = (id: string, x: number): DraftDelta => ({
  label: "Move",
  time: 0,
  author: "ada",
  before: [{ id, type: "line", a: { x: 0, y: 0 } }],
  after: [{ id, type: "line", a: { x, y: 0 } }],
});

/**
 * A step that RENAMES A LAYER — §18.3's name-table half, and no entity at all.
 *
 * ⚠⚠ **This is the shape that used to be dropped on the floor.** `DraftDeltaSchema`
 * is `.strict()` and had no `tables` field, so this frame failed validation — and an
 * invalid frame is answered with `bad_message` and discarded WHOLE, so a push that
 * mixed a rename with geometry lost the geometry too. Renaming a layer, adding a text
 * style and editing a dimension style were all unpushable.
 */
const renameDelta = (from: string, to: string): DraftDelta => ({
  label: "Rename layer",
  time: 0,
  author: "ada",
  // ⚠ Both entity halves EMPTY, deliberately: a rename touches no entity, and a
  // schema demanding otherwise would have made this unrepresentable rather than
  // merely unvalidated.
  before: [],
  after: [],
  tables: {
    before: [{ kind: "layer", name: from, value: { color: "#ff0000", frozen: false } }],
    after: [{ kind: "layer", name: to, value: { color: "#ff0000", frozen: false } }],
  },
});

const ROOM = "doc:proj1/dwg1";

test("a push reaches peers, and the pusher learns where its own work landed", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("push") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("wall", 5), delta("wall", 6)] });

    // ⚠ The pusher's echo carries the SEQ — the one thing it could not know itself.
    const echo = await a.nextOf("draftLog");
    assert.deepEqual(echo.entries.map((e) => e.seq), [1, 2]);
    assert.equal(echo.head, 2);

    // And the peer receives the same deltas as a live fan-out.
    const fan = await b.nextOf("draftLog");
    assert.deepEqual(fan.entries.map((e) => e.seq), [1, 2]);
    assert.equal(fan.entries[0]?.clientId, "A");
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠⚠ a NAME-TABLE step pushes, reaches a peer, and comes back byte-identical", async () => {
  // §18.3's tables over a real socket. The server stores and orders; it never looks
  // inside `tables` any more than it looks inside `after`, so the assertion that
  // matters is that the payload survives the round trip UNALTERED — a `value`
  // silently reshaped by the schema would merge wrong on the client and the server
  // would report nothing.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("tables") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    const step = renameDelta("WALLS", "CORE");
    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [step] });

    // ⚠ **How this fails when the schema stops carrying `tables` is worth knowing,
    // because it is not an assertion.** The push is answered with `bad_message`,
    // `nextOf` skips every frame that is not a `draftLog`, and the failure arrives
    // as `timeout waiting for server msg` after 1.5 s — checked by removing the
    // field and reading the output, not assumed. Loud enough, but a reader chasing
    // a timeout should know the cause is a REJECTED frame rather than a slow one.
    const echo = await a.nextOf("draftLog");
    assert.equal(echo.entries.length, 1);
    assert.deepEqual(echo.entries[0]?.delta.tables, step.tables);

    const fan = await b.nextOf("draftLog");
    assert.deepEqual(fan.entries[0]?.delta.tables, step.tables);
    // And the entity half is still empty rather than invented.
    assert.deepEqual(fan.entries[0]?.delta.before, []);
    assert.deepEqual(fan.entries[0]?.delta.after, []);
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠⚠ a step made on a SHEET pushes, and its space survives the round trip", async () => {
  // §9's paper space over the wire. Without `space` on the schema this frame is
  // answered with `bad_message` and dropped WHOLE — so every edit a drafter makes on
  // a sheet, which is where title blocks and viewports live, would fail to share.
  //
  // The server does not interpret it. What matters is that it comes back unaltered,
  // because the CLIENT uses it to put restored geometry back on the right sheet.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("space") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    const onSheet: DraftDelta = { ...delta("titleblock", 5), space: "layout:1" };
    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [onSheet] });

    const echo = await a.nextOf("draftLog");
    assert.equal(echo.entries[0]?.delta.space, "layout:1");
    const fan = await b.nextOf("draftLog");
    assert.equal(fan.entries[0]?.delta.space, "layout:1");
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠ a MODEL-space step carries no `space` at all", async () => {
  // The vacuity guard, and the back-compatibility one: absence means model, so an
  // ordinary drawing's frames are byte-identical to what they were before the field
  // existed. A server that defaulted it to a string would change every one of them.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("no-space") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    clients.push(a);
    await a.open();
    a.hello(ROOM, "A");
    await a.nextOf("welcome");

    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("wall", 5)] });
    const echo = await a.nextOf("draftLog");
    assert.equal(echo.entries[0]?.delta.space, undefined);
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠⚠ a SHEET's own row pushes, and its `ref` handle survives the round trip", async () => {
  // §9's sheets in §18.3's table half — the FOURTH field this `.strict()` schema
  // rejected after Draft had already started sending it, and the third to cost a
  // whole push. `ref` landed on Draft's `TableRecord` with sheets and is set by all
  // four layout commands, so adding, deleting or renaming a sheet, or changing its
  // page setup, produced a frame answered with `bad_message` and dropped WHOLE.
  //
  // ⚠ **`sheetRow` below is a real delta, not a plausible one.** It was taken from
  // `AddLayoutCommand` run through a real `CommandSession` in the Draft checkout and
  // copied here verbatim, because the two previous instances of this defect were
  // both found by parsing what the client ACTUALLY emits rather than what this side
  // imagined it emits.
  //
  // ⚠ **How this fails when `ref` is not carried is a TIMEOUT, not an assertion** —
  // `nextOf` skips the `bad_message` frame and gives up after 1.5 s. Checked by
  // reverting the schema and reading the output, the same way the `tables` test
  // above records it.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("ref") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    const sheetRow: DraftDelta = {
      label: "Add sheet",
      time: 0,
      author: "ada",
      before: [],
      after: [],
      tables: {
        before: [],
        after: [
          { kind: "layout", name: "Plan", value: { paper: { width: 36, height: 24 } }, ref: "layout:2" },
        ],
      },
    };
    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [sheetRow] });

    const echo = await a.nextOf("draftLog");
    assert.deepEqual(echo.entries[0]?.delta.tables, sheetRow.tables);

    const fan = await b.nextOf("draftLog");
    // ⚠ The peer's copy is what matters: `ref` is how a restored sheet keeps the id
    // its geometry's deltas name, so a handle stripped in transit leaves the page
    // blank on the far side and reports nothing.
    assert.equal(fan.entries[0]?.delta.tables?.after[0]?.ref, "layout:2");
    // And `ref` stayed OUTSIDE `value`, which is the half of the contract a server
    // that "helpfully" normalised the row would break: Draft merges on `value` alone,
    // so a handle folded in becomes a property conflict on a field nobody set.
    assert.deepEqual(fan.entries[0]?.delta.tables?.after[0]?.value, {
      paper: { width: 36, height: 24 },
    });
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠ a LAYER row carries no `ref` at all — a layer's id IS its name", async () => {
  // The vacuity guard, and the same shape as the model-space one above: only a
  // layout has a handle that is not its name, so absence has to survive too. A
  // server that defaulted `ref` to a string would put one on every layer, text style
  // and dimension style in every drawing — and Draft's restore path reads it.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("no-ref") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    clients.push(a);
    await a.open();
    a.hello(ROOM, "A");
    await a.nextOf("welcome");

    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [renameDelta("WALLS", "CORE")] });
    const echo = await a.nextOf("draftLog");
    const row = echo.entries[0]?.delta.tables?.after[0];
    // ⚠ `assert.equal(row.ref, undefined)` would also pass on a row that HAS the key
    // set to undefined, which is a different thing on the wire — `JSON.stringify`
    // drops one and keeps neither honest. Ask whether the key is there.
    assert.equal("ref" in (row as object), false, "`ref` was invented for a layer row");
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("a step carrying BOTH halves keeps both", async () => {
  // The mixed case, which is what a real command produces: `RestoreCommand` writes
  // entities and table rows as one step. A schema that accepted the halves only
  // separately would drop one of them here.
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("both-halves") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    clients.push(a);
    await a.open();
    a.hello(ROOM, "A");
    await a.nextOf("welcome");

    const mixed: DraftDelta = { ...delta("wall", 5), tables: renameDelta("A", "B").tables };
    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [mixed] });

    const echo = await a.nextOf("draftLog");
    assert.equal(echo.entries[0]?.delta.after.length, 1);
    assert.deepEqual(echo.entries[0]?.delta.tables, mixed.tables);
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠ two drafters editing ONE entity: the server keeps both and resolves neither", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("both") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("wall", 5)] });
    await a.nextOf("draftLog");
    b.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("wall", 9)] });
    await b.nextOf("draftLog");

    /**
     * ⚠ A THIRD client pulls, and that is not incidental. Asking A to pull would
     * mean reading past the fan-out of B's push already sitting in A's queue — a
     * `draftLog` frame that looks exactly like a pull reply and carries one entry.
     * The first version of this test did that and asserted against the wrong frame.
     * A fresh joiner has no fan-out to confuse it with.
     */
    const c = new TestClient(server.url);
    clients.push(c);
    await c.open();
    c.hello(ROOM, "C");
    await c.nextOf("welcome");
    c.send({ t: "draftPull", branch: DRAFT_TRUNK, since: 0 });
    const log = await c.nextOf("draftLog");

    // Under LWW one of these would have overwritten the other by timestamp —
    // silently deciding the case §18.3 marks CONFLICT.
    assert.equal(log.entries.length, 2, "both drafters' work survives");
    assert.deepEqual(log.entries.map((e) => e.clientId), ["A", "B"]);
  } finally {
    // ⚠ In `finally`, and this is the bug that made a FAILING assertion look like a
    // HANG: sockets left open keep `server.close()` waiting forever, so the real
    // error never printed and the run died on a timeout instead.
    for (const c of clients) c.close();
    await server.close();
  }
});

test("branches: created, announced to everyone, and served to a later joiner", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("branch") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    clients.push(a);
    await a.open();
    a.hello(ROOM, "A", "ada@co");
    await a.nextOf("welcome");

    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("e1", 1)] });
    await a.nextOf("draftLog");
    a.send({ t: "draftBranch", name: "north-wing", from: DRAFT_TRUNK, forkSeq: 1 });

    const announced = await a.nextOf("draftBranches");
    const wing = announced.branches.find((x) => x.name === "north-wing");
    assert.ok(wing, "the creator hears about its own branch");
    assert.equal(wing.forkSeq, 1);
    // ⚠ Attribution comes from the validated `hello`, never from the push frame.
    assert.equal(wing.author, "ada@co");

    // ⚠⚠ A LATER JOINER is told the branches on join. Without this it cannot NAME a
    // branch, so it can never pull one — the drawing's history is unreachable.
    const b = new TestClient(server.url);
    clients.push(b);
    await b.open();
    b.hello(ROOM, "B");
    await b.nextOf("welcome");
    const onJoin = await b.nextOf("draftBranches");
    assert.deepEqual(onJoin.branches.map((x) => x.name).sort(), [DRAFT_TRUNK, "north-wing"]);
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("a client is granted a TAG and a range, and two clients never share either", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("ids") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    const b = new TestClient(server.url);
    clients.push(a, b);
    await a.open();
    await b.open();
    a.hello(ROOM, "A");
    b.hello(ROOM, "B");
    await a.nextOf("welcome");
    await b.nextOf("welcome");

    a.send({ t: "draftIdReq" });
    const first = await a.nextOf("draftIds");
    b.send({ t: "draftIdReq" });
    const second = await b.nextOf("draftIds");

    // ⚠⚠ §18.2's whole point: two clients drawing at once cannot mint one handle.
    // The TAG is what guarantees that — `00-2A` and `01-2A` are different strings.
    assert.notEqual(first.tag, second.tag);
    // ⚠ And the tag must be one Draft will ACCEPT: `setAuthorTag` throws otherwise,
    // so a malformed tag breaks the client at the moment it joins.
    assert.match(first.tag, DRAFT_TAG_PATTERN);
    assert.match(second.tag, DRAFT_TAG_PATTERN);
    // ⚠ A `range` was asserted here too, "the backstop for an unscoped drawing". It
    // is gone: the client never read it, and Draft mints a tag in `createDrawing`, so
    // no unscoped drawing exists for it to protect. The tag was always the half doing
    // the work — which is what the two assertions above were already measuring.
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("a push to a branch that does not exist is REFUSED, not silently created", async () => {
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: tmpDir("unknown") });
  const clients: TestClient[] = [];
  try {
    const a = new TestClient(server.url);
    clients.push(a);
    await a.open();
    a.hello(ROOM, "A");
    await a.nextOf("welcome");

    a.send({ t: "draftPush", branch: "ghost", deltas: [delta("e1", 1)] });
    const refused = await a.nextOf("draftRefused");
    // ⚠ A refusal, never an `error` frame — §18.4 needs the error path kept clear
    // for things that are actually errors, because divergence is not one.
    assert.equal(refused.reason, "unknown-branch");
    assert.equal(refused.branch, "ghost");
  } finally {
    for (const c of clients) c.close();
    await server.close();
  }
});

test("⚠⚠ the version history SURVIVES A SERVER RESTART", async () => {
  // The property the whole durable-table design exists for. A drawing's history
  // living only in a room's memory, or in a snapshot pruned at checkpoint, would
  // pass every other test in this file.
  const dataDir = tmpDir("restart");
  const first = await startSelfHostedServer({ ...baseConfig, dataDir });
  try {
    const a = new TestClient(first.url);
    await a.open();
    a.hello(ROOM, "A", "ada@co");
    await a.nextOf("welcome");
    a.send({ t: "draftPush", branch: DRAFT_TRUNK, deltas: [delta("e1", 1), delta("e2", 2)] });
    await a.nextOf("draftLog");
    a.send({ t: "draftBranch", name: "wing", from: DRAFT_TRUNK, forkSeq: 2 });
    await a.nextOf("draftBranches");
    a.send({ t: "draftIdReq" });
    const granted = await a.nextOf("draftIds");
    a.close();
    await new Promise((r) => setTimeout(r, 50));
    await first.close();

    // A new process, the same data directory.
    const second = await startSelfHostedServer({ ...baseConfig, dataDir });
    let b: TestClient | undefined;
    try {
      b = new TestClient(second.url);
      await b.open();
      b.hello(ROOM, "B");
      await b.nextOf("welcome");

      // The branches came back...
      const branches = await b.nextOf("draftBranches");
      assert.deepEqual(branches.branches.map((x) => x.name).sort(), [DRAFT_TRUNK, "wing"]);

      // ...and so did every delta.
      b.send({ t: "draftPull", branch: DRAFT_TRUNK, since: 0 });
      const log = await b.nextOf("draftLog");
      assert.deepEqual(log.entries.map((e) => e.seq), [1, 2]);

      // ⚠ And the TAG counter did not wind back: B gets a DIFFERENT tag from the one
      // A holds, where a restart re-minting from zero would hand B the tag A's
      // existing ids are already written under. The id counter was asserted here
      // too, and went with the lease — this is the half that mattered.
      b.send({ t: "draftIdReq" });
      const fresh = await b.nextOf("draftIds");
      assert.notEqual(fresh.tag, granted.tag);
    } finally {
      b?.close();
      await second.close();
    }
  } finally {
    await first.close().catch(() => {});
  }
});
