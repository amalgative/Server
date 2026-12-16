/**
 * The sheet surface over a real socket — `amalgative_manage` ROADMAP 4.1/4.3.
 *
 * Until this existed the sheet room was reachable only by calling `Room` directly:
 * `ws-host` routed `op` / `presence` / `ping` and had no `sheetOp` client frame, so
 * every guarantee the room enforces was untested through the one path a client
 * actually takes.
 *
 * ⚠ **The grant is resolved by the AUTHORIZER, not by this package.** Resolving one
 * means reading the sheet's rows and columns and the reader's dynamic views (§14.2) —
 * storage work each app does and `ws-host` deliberately cannot. So these tests supply
 * their own authorizer, which is exactly the seam `apps/self-hosted` and
 * `cloud-session-server` will fill.
 *
 * ⚠ **What is still owed after this:** neither shipping app issues a grant yet,
 * because neither can read Manage's permission model — `docs/hosting.md` §2.6's "the
 * server needs an API for the model, not just an enforcement point". A doc room is
 * unaffected either way: an authorizer that returns no grant leaves the sheet surface
 * unreachable, which is what a markup room wants.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import {
  ALL,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  makeGrant,
  some,
  type ClientMsg,
  type Grant,
  type ServerMsg,
  type SheetOp,
  type CommentOp,
} from "@amalgative/protocol";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { attachWsHost, DEFAULT_LIMITS, type Authorizer } from "../src/host.ts";

const ROOM = "project:p1";
const SHEET = "sh1";

/** Grants by identity — the authorizer's job, faked at the size of a test. */
const GRANTS: Record<string, Grant> = {
  pm: makeGrant({
    role: "owner",
    rows: ALL,
    columns: ALL,
    editableColumns: ["name", "dur", "pct", "start"],
    seesRoster: true,
  }),
  // §14.2's worked example: twelve rows of four hundred, six columns of twelve.
  sub: makeGrant({
    role: "editor",
    rows: some(["r1"]),
    columns: some(["name", "pct"]),
    editableColumns: ["pct"],
    seesRoster: true,
  }),
  // A dynamic-view recipient: same rows, and shown nobody.
  lonely: makeGrant({
    role: "editor",
    rows: some(["r1"]),
    columns: some(["name", "pct"]),
    editableColumns: ["pct"],
  }),
  // A read-only member — for A5's declaration, which only a writer may make.
  onlooker: makeGrant({ role: "viewer", rows: ALL, columns: ALL, seesRoster: true }),
  // A second full member — what `permissionModel.ts` issues to membership — for the
  // resource calendars (wire 1.1.0), which only a reader of the whole sheet is sent.
  mate: makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true }),
  // Every row, SOME columns — for shared scenarios (wire 1.4.0), which only a full member is sent.
  colsonly: makeGrant({ role: "editor", rows: ALL, columns: some(["name", "pct"]), editableColumns: ["pct"], seesRoster: true }),
  // A full member whose IDENTITY the authorizer vouches for (`VOUCHED`) — and who forges authors.
  forger: makeGrant({ role: "editor", rows: ALL, columns: ALL, editableColumns: ALL, seesRoster: true }),
};

/**
 * Identities the test authorizer VOUCHES for (`AuthResult.identity`) — as a host reading a signed
 * ticket would. Everybody else is unvouched, and the room falls back to their ops' `author`.
 */
const VOUCHED: Record<string, string> = { forger: "bob" };

async function startHost(): Promise<{ url: string; manager: RoomManager; stop: () => Promise<void> }> {
  const saved = new Map<string, never>();
  const manager = new RoomManager(
    { loadSnapshot: async () => null, saveSnapshot: async () => void saved },
    { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 },
  );
  const authorize: Authorizer = (hello) => {
    const grant = GRANTS[hello.identity ?? ""];
    const vouched = VOUCHED[hello.identity ?? ""];
    return grant
      ? { ok: true, role: "editor", grant, ...(vouched ? { identity: vouched } : {}) }
      : { ok: true, role: "editor" };
  };
  const server: Server = createServer(() => {});
  const wss = attachWsHost(server, { manager, authorize, heartbeatMs: 0 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${port}`,
    manager,
    // ⚠ The WebSocketServer must be closed before the HTTP one, and its live
    // sockets terminated. `server.close()` waits for connections to drain, and an
    // open upgraded socket never drains — the whole file hangs rather than failing.
    stop: async () => {
      await manager.shutdown();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

class Client {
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
  /** The next frame of one type, skipping others (presence arrives unbidden). */
  async nextOf<T extends ServerMsg["t"]>(t: T, timeoutMs = 1500): Promise<Extract<ServerMsg, { t: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.next(Math.max(1, deadline - Date.now()));
      if (m.t === t) return m as Extract<ServerMsg, { t: T }>;
    }
  }
  /**
   * Wait for a `presence` frame satisfying `ok`, skipping ones that do not.
   *
   * ⚠ **Not a weakened assertion — a necessary one.** The roster is broadcast on
   * every join, so by the time a test makes somebody MOVE there are already
   * presence frames queued from join time, and `nextOf("presence")` returns the
   * oldest. Asserting against that reads the anchor from before the move, which is
   * exactly how this test failed first time round. If the narrowing were broken this
   * times out and fails, which is the property that matters.
   */
  async untilPresence(
    ok: (m: Extract<ServerMsg, { t: "presence" }>) => boolean,
    timeoutMs = 1500,
  ): Promise<Extract<ServerMsg, { t: "presence" }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const m = await this.nextOf("presence", Math.max(1, deadline - Date.now()));
      if (ok(m)) return m;
    }
  }

  /** Assert NO frame of a type arrives — the shape most of these tests need. */
  async expectSilence(t: ServerMsg["t"], ms = 250): Promise<void> {
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      let m: ServerMsg;
      try {
        m = await this.next(left);
      } catch {
        return; // timed out — which is the pass
      }
      assert.notEqual(m.t, t, `received a ${t} frame that should have been withheld`);
    }
  }
  hello(clientId: string, identity: string, since?: number): void {
    this.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      room: ROOM,
      clientId,
      token: "",
      identity,
      presence: { name: clientId, color: "#0a0", sheet: { sheetId: SHEET, rowId: "r1", columnId: "pct", editing: false } },
      ...(since !== undefined ? { since } : {}),
    });
  }
  close(): void {
    this.ws.close();
  }
}

const cell = (rowId: string, columnId: string, value: unknown, ts: number, author = "pm"): SheetOp => ({
  kind: "cell",
  sheetId: SHEET,
  rowId,
  columnId,
  value: value as string,
  ts,
  author,
});

const row = (rowId: string, ts: number, author = "pm"): SheetOp => ({
  kind: "row",
  sheetId: SHEET,
  rowId,
  parentId: null,
  order: "m",
  ts,
  author,
});

/**
 * A host with a joined PM and two seeded rows, torn down whatever happens.
 *
 * ⚠ **The `finally` is not tidiness.** An assertion that throws before teardown
 * leaves an upgraded socket open, and `server.close()` waits for connections that
 * never drain — so a single failing assertion hangs the whole FILE instead of
 * failing it, and node reports nothing. That cost a run to diagnose.
 */
async function withHost(
  body: (h: {
    url: string;
    manager: RoomManager;
    pm: Client;
    client: (clientId: string, identity: string, since?: number) => Promise<Client>;
  }) => Promise<void>,
): Promise<void> {
  const h = await startHost();
  const opened: Client[] = [];
  const client = async (clientId: string, identity: string, since?: number) => {
    const c = new Client(h.url);
    opened.push(c);
    await c.open();
    c.hello(clientId, identity, since);
    return c;
  };
  try {
    const pm = await client("PM", "pm");
    await pm.nextOf("welcome");
    // A5: the host declares which columns the engine owns before any cell is taken.
    (await h.manager.get(ROOM)).setDerivedColumns(SHEET, ["start"]);
    pm.send({ t: "sheetOp", ops: [row("r1", 1), row("r9", 2)] });
    await new Promise((r) => setTimeout(r, 60));
    await body({ url: h.url, manager: h.manager, pm, client });
  } finally {
    for (const c of opened) c.close();
    await h.stop();
  }
}

// ---------------------------------------------------------------------------
// The control — the frame exists and works at all
// ---------------------------------------------------------------------------

test("a sheet op sent over the socket reaches the room and fans out", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");

    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 50, 10)] });
    const got = await sub.nextOf("sheetOp");
    assert.equal(got.ops.length, 1);
    assert.equal(got.ops[0]?.kind === "cell" && got.ops[0].value, 50);
    // …and it really landed in the room, not just on the wire.
    const state = (await manager.get(ROOM)).sheetSnapshot(GRANTS.pm!)[SHEET];
    assert.equal(state?.cells.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Invariant 6 — the grant is the host's, never the client's
// ---------------------------------------------------------------------------

test("⚠ a client with NO grant is refused every cell op", async () => {
  // An authorizer that returns no grant leaves the sender on `DENY_ALL`. The failure
  // mode is a writer who is refused and told, never one who silently writes into
  // somebody else's programme.
  await withHost(async ({ client }) => {
    const stranger = await client("X", "nobody-with-a-grant");
    await stranger.nextOf("welcome");
    stranger.send({ t: "sheetOp", ops: [cell("r1", "pct", 99, 20, "X")] });
    const refusal = await stranger.nextOf("sheetRefused");
    assert.equal(refusal.refused.length, 1);
    assert.equal(refusal.refused[0]?.reason, "role");
  });
});

test("⚠ a write outside the sender's rows is refused, and never fanned out", async () => {
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    // `sub` holds r1 only. r9 exists, and they must not be able to touch it.
    sub.send({ t: "sheetOp", ops: [cell("r9", "pct", 99, 30, "SUB")] });
    const refusal = await sub.nextOf("sheetRefused");
    assert.equal(refusal.refused[0]?.reason, "row");
    await pm.expectSilence("sheetOp", 200);
  });
});

test("⚠ a refusal goes to its AUTHOR alone, never to the room", async () => {
  // "Somebody was refused a cell" is information about a row the other members may
  // not be allowed to know exists — the same leak §2.6's op filter is for.
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    sub.send({ t: "sheetOp", ops: [cell("r9", "name", "peek", 31, "SUB")] });
    await sub.nextOf("sheetRefused");
    await pm.expectSilence("sheetRefused", 200);
  });
});

test("⚠ A5 — a derived column is refused over the socket too", async () => {
  // The gate is the room's; this proves the socket path reaches it rather than going
  // round it. An OWNER writing every column still cannot write `start`.
  await withHost(async ({ pm }) => {
    pm.send({ t: "sheetOp", ops: [cell("r1", "start", "2026-01-05", 40)] });
    const refusal = await pm.nextOf("sheetRefused");
    assert.equal(refusal.refused[0]?.reason, "derived-column");
  });
});

// ---------------------------------------------------------------------------
// The welcome frame
// ---------------------------------------------------------------------------

test("⚠ the welcome carries the reader's NARROWED sheet, not the whole programme", async () => {
  await withHost(async ({ pm, client }) => {
    pm.send({
      t: "sheetOp",
      ops: [cell("r1", "name", "Excavate", 50), cell("r9", "name", "Contingency", 51)],
    });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB", "sub");
    const w = await sub.nextOf("welcome");
    const state = w.snapshot.sheet?.[SHEET];
    assert.ok(state, "the welcome carried no sheet at all");
    assert.deepEqual(state.rows.map((r) => r.rowId), ["r1"], "r9 reached a reader who may not see it");
    assert.deepEqual(
      state.cells.map((c) => c.value),
      ["Excavate"],
      "a cell outside the reader's grant reached their welcome",
    );
    // ⚠ A5's declaration is narrowed too: `start` is not in `sub`'s columns.
    assert.deepEqual(state.derivedColumnIds, []);
  });
});

test("a doc-room client gets no sheet key — the control for the welcome above", async () => {
  // An authorizer that returns no grant must leave `welcome` exactly as the editor
  // has always received it.
  await withHost(async ({ client }) => {
    const editor = await client("ED", "no-grant-here");
    const w = await editor.nextOf("welcome");
    assert.equal(w.snapshot.sheet, undefined);
  });
});

// ---------------------------------------------------------------------------
// Presence, over the socket
// ---------------------------------------------------------------------------

test("⚠ §14.2 — a dynamic-view recipient's roster contains only themselves", async () => {
  // `lonely` has the same rows and columns as `sub` and differs only in
  // `seesRoster`. Getting this over a real socket matters: the roster is emitted
  // three times, and the joiner's own `welcome` is the emission that gets forgotten.
  await withHost(async ({ client }) => {
    const lonely = await client("LONELY", "lonely");
    const w = await lonely.nextOf("welcome");
    assert.deepEqual(w.members.map((m) => m.clientId), ["LONELY"]);
  });
});

test("⚠ a member WITH `seesRoster` sees the team in their own welcome", async () => {
  // ⚠ This is the test that catches `setSheetGrant` being called AFTER `join`, and
  // it had to be added after a mutation proved the file did not catch it: the
  // dynamic-view test above passes either way, because `DENY_ALL` and a
  // roster-less grant both produce a self-only roster. Only a grant that SHOULD
  // see the team can tell the two apart. `join` computes the roster that goes
  // straight into `welcome`, so the grant has to be in the room before it runs.
  await withHost(async ({ client }) => {
    const sub = await client("SUB", "sub");
    const w = await sub.nextOf("welcome");
    assert.deepEqual(w.members.map((m) => m.clientId).sort(), ["PM", "SUB"]);
  });
});

test("⚠ another member's anchor is narrowed to the rows this reader may see", async () => {
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");

    // The PM moves to r9, which `sub` may not see.
    pm.send({
      t: "presence",
      presence: {
        name: "PM",
        color: "#f00",
        sheet: { sheetId: SHEET, rowId: "r9", columnId: "name", editing: true },
      },
    });
    const roster = await sub.untilPresence((m) =>
      m.members.some((x) => x.clientId === "PM" && x.presence.sheet?.rowId === null),
    );
    const seen = roster.members.find((m) => m.clientId === "PM");
    assert.deepEqual(
      seen?.presence.sheet,
      { sheetId: SHEET, rowId: null, columnId: null, editing: false },
      "the editing mark or the column survived a withheld row",
    );
  });
});

test("the control: a move to a VISIBLE row is reported in full", async () => {
  // Without this the test above would pass over a filter that nulled every anchor.
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    pm.send({
      t: "presence",
      presence: {
        name: "PM",
        color: "#f00",
        sheet: { sheetId: SHEET, rowId: "r1", columnId: "pct", editing: true },
      },
    });
    const roster = await sub.untilPresence((m) =>
      m.members.some((x) => x.clientId === "PM" && x.presence.sheet?.editing === true),
    );
    assert.deepEqual(roster.members.find((m) => m.clientId === "PM")?.presence.sheet, {
      sheetId: SHEET,
      rowId: "r1",
      columnId: "pct",
      editing: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Reconnect
// ---------------------------------------------------------------------------

test("⚠ a reconnect delta carries the SHEET ops, narrowed", async () => {
  // Without this a Manage client that reconnected inside the op-log window replayed
  // every markup op it missed and none of its sheet ops — and, believing itself
  // caught up, never asked for a snapshot. Silent divergence.
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    const first = await sub.nextOf("welcome");
    sub.close();

    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 75, 60), cell("r9", "pct", 10, 61)] });
    await new Promise((r) => setTimeout(r, 60));

    const back = await client("SUB", "sub", first.clock);
    const delta = await back.nextOf("sheetOp");
    assert.equal(delta.ops.length, 1, "the delta was not narrowed to this reader");
    assert.equal(delta.ops[0]?.kind === "cell" && delta.ops[0].rowId, "r1");
  });
});

// ---------------------------------------------------------------------------
// Abuse limits
// ---------------------------------------------------------------------------

test("an oversized sheet batch is rejected, like an oversized markup batch", async () => {
  await withHost(async ({ pm }) => {
    const many = Array.from({ length: 501 }, (_, i) => cell("r1", "pct", i, 100 + i));
    pm.send({ t: "sheetOp", ops: many });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    assert.match(err.message, /batch too large/);
  });
});

test("⚠ an authorizer that THROWS refuses the connection rather than hanging it", async () => {
  // ⚠ Found on 2026-07-30 by driving the real thing: a self-hosted authorizer that
  // had started reading a permission store was handed an undefined workspace id,
  // sqlite threw, and the rejected promise escaped the `message` handler — nothing
  // was ever sent, and the whole test FILE hung with no output rather than failing.
  //
  // A resolving authorizer is real work now (a store read), so this stopped being
  // theoretical the moment `AuthResult.grant` got a producer. The connection must
  // fail CLOSED and say so: an authorizer that could not answer has not said yes.
  const manager = new RoomManager(
    { loadSnapshot: async () => null, saveSnapshot: async () => {} },
    { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 },
  );
  const server: Server = createServer(() => {});
  const wss = attachWsHost(server, {
    manager,
    authorize: () => {
      throw new Error("the permission store is down");
    },
    heartbeatMs: 0,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const c = new Client(`ws://127.0.0.1:${port}`);
  try {
    await c.open();
    c.hello("ME", "sam");
    // ⚠ It has to arrive on its own. `nextOf` fails by TIMEOUT if nothing does,
    // which is exactly the failure being ruled out — the assertion and the bug
    // share a shape, so a green run here means a frame really came back.
    const err = (await c.nextOf("error")) as { code: string; message: string; fatal: boolean };
    assert.equal(err.code, "unauthorized");
    assert.equal(err.fatal, true);
    assert.match(err.message, /permission store is down/, "the cause was swallowed");
  } finally {
    c.close();
    await manager.shutdown();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---------------------------------------------------------------------------
// A5's derived-column declaration — client-sent, writer-only (2026-07-30)
// ---------------------------------------------------------------------------

test("⚠ a writer's declaration is accepted, and cell ops start working", async () => {
  // ⚠ **The bug this closes was found by driving a real server with two real
  // clients**: every cell op came back `columns-undeclared` while row ops went
  // through, because A5's gate wants a list no host could produce. The declaration
  // is the client's now — see `SheetColumnsMsgSchema` for what that costs.
  await withHost(async ({ manager, pm }) => {
    const room = await manager.get(ROOM);
    // The control: undeclared refuses, so the acceptance below means something.
    room.setDerivedColumns(SHEET, []);
    assert.deepEqual([...(room.derivedColumnsOf(SHEET) ?? [])], []);

    pm.send({ t: "sheetColumns", sheetId: SHEET, derivedColumnIds: ["start", "pct"] });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual([...(room.derivedColumnsOf(SHEET) ?? [])].sort(), ["pct", "start"]);
  });
});

test("⚠ a VIEWER's declaration is ignored — the room takes it from writers only", async () => {
  // The half that matters. A read-only connection declaring "nothing is derived"
  // would re-open A5 for everybody in the room.
  await withHost(async ({ manager, client }) => {
    const room = await manager.get(ROOM);
    room.setDerivedColumns(SHEET, ["start"]);

    const viewer = await client("EYE", "onlooker");
    await viewer.nextOf("welcome");
    viewer.send({ t: "sheetColumns", sheetId: SHEET, derivedColumnIds: [] });
    await new Promise((r) => setTimeout(r, 40));

    assert.deepEqual(
      [...(room.derivedColumnsOf(SHEET) ?? [])],
      ["start"],
      "a viewer re-declared the sheet's derived columns",
    );
  });
});

test("a declaration for a sheet nobody has declared still lands", async () => {
  await withHost(async ({ manager, pm }) => {
    const room = await manager.get(ROOM);
    pm.send({ t: "sheetColumns", sheetId: "sht_other", derivedColumnIds: ["x"] });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual([...(room.derivedColumnsOf("sht_other") ?? [])], ["x"]);
  });
});

test("⚠ a frame sent IMMEDIATELY after hello is not killed with 'send hello first'", async () => {
  // ⚠ **Found against a real server**: the hello branch awaits (room load, snapshot,
  // grant) and `joined` is only true at the end, so a second frame arriving in the
  // same tick fell through to the bottom guard and the connection was killed with a
  // FATAL error. The transport flushes queued ops the instant hello goes out, so
  // every reconnect carrying offline edits was racing this; A5's declaration made it
  // happen on every connection instead of some.
  const manager = new RoomManager(
    { loadSnapshot: async () => null, saveSnapshot: async () => {} },
    { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 },
  );
  const server: Server = createServer(() => {});
  const wss = attachWsHost(server, {
    manager,
    authorize: () => ({ ok: true, role: "editor", grant: GRANTS.pm! }),
    heartbeatMs: 0,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  const c = new Client(`ws://127.0.0.1:${port}`);
  try {
    await c.open();
    c.hello("ME", "pm");
    // No await between them — this is the race.
    c.send({ t: "sheetColumns", sheetId: SHEET, derivedColumnIds: ["start"] });
    const first = await c.nextOf("welcome");
    assert.equal(first.t, "welcome", "the connection was refused before it joined");
    await new Promise((r) => setTimeout(r, 40));
    const room = await manager.get(ROOM);
    assert.deepEqual(
      [...(room.derivedColumnsOf(SHEET) ?? [])],
      ["start"],
      "the frame that raced hello was dropped rather than handled in order",
    );
  } finally {
    c.close();
    await manager.shutdown();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---------------------------------------------------------------------------
// §13.4's history over the socket — amalgative_manage D16
// ---------------------------------------------------------------------------

test("§13.4 — a member asks for history and gets it, newest first", async () => {
  await withHost(async ({ pm }) => {
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 10, 11), cell("r1", "pct", 20, 12)] });
    await new Promise((r) => setTimeout(r, 60));

    pm.send({ t: "sheetHistoryReq", sheetId: SHEET });
    const got = await pm.nextOf("sheetHistory");
    const cells = got.entries.filter((e) => e.kind === "cell" && e.columnId === "pct");
    assert.equal(cells.length, 2);
    // Newest first, and BOTH values are there — §13.4's old value and new value.
    assert.equal(cells[0]!.after, 20);
    assert.equal(cells[0]!.before, 10);
  });
});

test("⚠⚠ a FILTERED reader never receives the history of a row they cannot see", async () => {
  // ⚠ The probe an attacker sends: skip the rows you were denied and ask the
  // history instead. History is a second path to the same cell values, so this is
  // the request that would rebuild the programme one entry at a time.
  await withHost(async ({ pm, client }) => {
    // `sub` may see r1 only; `r9` exists and is not theirs.
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 42, 20), cell("r9", "name", "SECRET TASK", 21)] });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    sub.send({ t: "sheetHistoryReq", sheetId: SHEET });
    const got = await sub.nextOf("sheetHistory");

    assert.equal(
      got.entries.some((e) => e.rowId === "r9"),
      false,
      "a hidden row's history reached a filtered reader",
    );
    // Nothing of it survives anywhere in the frame — values included.
    assert.equal(JSON.stringify(got).includes("SECRET TASK"), false, "a hidden row's VALUE was served");
    assert.equal(JSON.stringify(got).includes("r9"), false);
    // The control: they DO get their own row, so this is not empty for the wrong reason.
    assert.equal(got.entries.some((e) => e.rowId === "r1"), true);
  });
});

test("⚠⚠ a filtered reader never receives the history of a COLUMN they cannot see", async () => {
  await withHost(async ({ pm, client }) => {
    // `sub` sees name + pct, never `dur`.
    pm.send({ t: "sheetOp", ops: [cell("r1", "dur", "99d", 30), cell("r1", "pct", 5, 31)] });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB2", "sub");
    await sub.nextOf("welcome");
    sub.send({ t: "sheetHistoryReq", sheetId: SHEET });
    const got = await sub.nextOf("sheetHistory");

    assert.equal(got.entries.some((e) => e.columnId === "dur"), false);
    assert.equal(JSON.stringify(got).includes("99d"), false, "a hidden column's VALUE was served");
    assert.equal(got.entries.some((e) => e.columnId === "pct"), true, "control: their own column came through");
  });
});

test("⚠ `total` is what THIS READER may see, not what the room holds", async () => {
  // Sending the room's true count would tell a subcontractor how many changes they
  // are not being shown — a row-existence signal with a number attached.
  await withHost(async ({ pm, client }) => {
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 1, 40), cell("r9", "name", "x", 41), cell("r9", "name", "y", 42)] });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB3", "sub");
    await sub.nextOf("welcome");
    sub.send({ t: "sheetHistoryReq", sheetId: SHEET });
    const got = await sub.nextOf("sheetHistory");
    assert.equal(got.total, got.entries.length);
    assert.equal(got.entries.every((e) => e.rowId === "r1"), true);
  });
});

test("⚠ a client cannot name its own page size — the limit is CLAMPED", async () => {
  // ⚠ **The probe has to exceed the ceiling or it proves nothing.** The first draft
  // recorded one entry and asked for a million: an unclamped limit returns that one
  // entry too, so the mutation removing the clamp left it green. It now records more
  // than a page, applied straight to the room because `maxOpsPerBatch` is 500 and
  // the socket's token bucket is not what is under test.
  await withHost(async ({ manager, pm }) => {
    const room = await manager.get(ROOM);
    const many: SheetOp[] = Array.from({ length: 600 }, (_, i) => cell("r1", "pct", i, 1000 + i));
    room.applySheetOps("PM", many, GRANTS.pm!);

    pm.send({ t: "sheetHistoryReq", sheetId: SHEET, limit: 1_000_000 });
    const got = await pm.nextOf("sheetHistory");
    assert.equal(got.entries.length, 500, `the clamp was ignored: ${got.entries.length}`);
    // ⚠ And `total` still reports everything this reader may see, so the page being
    // a window is visible rather than silent.
    assert.ok(got.total > 500, `total should exceed the page: ${got.total}`);
  });
});

test("⚠ history is scoped to the sheet asked for", async () => {
  await withHost(async ({ pm }) => {
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 3, 60)] });
    await new Promise((r) => setTimeout(r, 60));
    pm.send({ t: "sheetHistoryReq", sheetId: "some-other-sheet" });
    const got = await pm.nextOf("sheetHistory");
    assert.equal(got.sheetId, "some-other-sheet");
    assert.deepEqual(got.entries, []);
  });
});

// ---------------------------------------------------------------------------
// §13.1's comments on JOIN — `Room.commentStateFor` had no caller until now
// ---------------------------------------------------------------------------

const postOp = (commentId: string, rowId: string | null, ts: number, author = "pm"): CommentOp => ({
  kind: "post",
  commentId,
  stamp: { ts, author },
  rowId,
  parentId: null,
  author,
  at: 1_800_000_000_000,
  body: "is this the right pour?",
});

test("⚠⚠ a JOINER is sent the comments already in the room", async () => {
  // Without this the whole feature reads as broken to the second person to arrive:
  // comments sync live, and every existing thread is invisible to them.
  await withHost(async ({ pm, client }) => {
    pm.send({ t: "commentOp", ops: [postOp("c1", "r1", 10)] });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    const got = await sub.nextOf("commentOp");
    assert.equal(got.ops.length, 1);
    assert.equal(got.ops[0]!.commentId, "c1");
    assert.equal(got.ops[0]!.kind, "post", "a joiner cannot place an op that is not a post");
  });
});

test("⚠⚠ join hydration is NARROWED — a comment on an ungranted row is withheld", async () => {
  // `sub`'s grant is rows `["r1"]`. A comment on r9 must not reach them, and its
  // absence must be total: an empty frame still says something happened somewhere.
  await withHost(async ({ pm, client }) => {
    pm.send({ t: "commentOp", ops: [postOp("c9", "r9", 11)] });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    await sub.expectSilence("commentOp", 250);

    // The control: the PM, who may see r9, DOES get it on their own join — or the
    // assertion above would pass against a host that hydrates nobody.
    const pm2 = await client("PM2", "pm");
    await pm2.nextOf("welcome");
    const got = await pm2.nextOf("commentOp");
    assert.equal(got.ops.some((o) => o.commentId === "c9"), true);
  });
});

test("⚠ an EDITED comment arrives as a post plus its edit, and the old body does not", async () => {
  await withHost(async ({ pm, client }) => {
    pm.send({ t: "commentOp", ops: [postOp("c1", "r1", 10)] });
    await new Promise((r) => setTimeout(r, 60));
    pm.send({
      t: "commentOp",
      ops: [{ kind: "edit", commentId: "c1", stamp: { ts: 20, author: "pm" }, body: "revised", editedAt: 2 }],
    });
    await new Promise((r) => setTimeout(r, 60));

    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    const got = await sub.nextOf("commentOp");
    assert.equal(got.ops[0]!.kind, "post", "the post must come first or the client drops the edit");
    assert.ok(got.ops.some((o) => o.kind === "edit" && o.body === "revised"));
    assert.equal(
      JSON.stringify(got.ops).includes("is this the right pour?"),
      false,
      "the superseded body reached somebody who never saw it",
    );
  });
});

test("⚠ a room with no comments sends no frame at all", async () => {
  await withHost(async ({ client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    await sub.expectSilence("commentOp", 250);
  });
});

// ---------------------------------------------------------------------------
// Resource calendars — Sequence 0.6.5, wire 1.1.0 — over the socket
// ---------------------------------------------------------------------------

const calendarOp = (resourceId: string, value: Record<string, unknown> | null, ts: number, author = "pm"): SheetOp => ({
  kind: "resourceCalendar",
  sheetId: SHEET,
  resourceId,
  value,
  ts,
  author,
});
const LEAVE = { exceptions: [{ date: "2026-01-07", working: false }] };

test("⚠⚠ a valid calendar op is RELAYED to a peer member in its own frame, and lands in the room", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");

    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 30)] });
    const got = await mate.nextOf("sheetOp");
    assert.deepEqual(got.ops, [calendarOp("res_alice", LEAVE, 30)]);
    const state = (await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET];
    assert.deepEqual(state?.calendars?.map((o) => o.resourceId), ["res_alice"]);
    // …and the joiner after it is served the calendar in the welcome.
    const late = await client("LATE", "mate");
    const welcome = await late.nextOf("welcome");
    assert.deepEqual(welcome.snapshot.sheet?.[SHEET]?.calendars?.map((o) => o.value), [LEAVE]);
  });
});

test("⚠⚠ a MALFORMED calendar op is refused as `bad_message`, and nothing is stored or relayed", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [{ ...calendarOp("res_alice", null, 31), value: "Mon-Fri" } as unknown as SheetOp] });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    assert.equal(err.fatal, false, "a bad frame must not end the session");
    await mate.expectSilence("sheetOp");
    assert.equal((await manager.get(ROOM)).sheetSnapshot(GRANTS.pm!)[SHEET]?.calendars, undefined);
  });
});

test("⚠⚠ the control: an UNKNOWN op kind is still refused as `bad_message`", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [{ ...calendarOp("res_alice", LEAVE, 32), kind: "resourceHoliday" } as unknown as SheetOp] });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    await mate.expectSilence("sheetOp");
  });
});

test("⚠⚠ a reconnect delta puts each calendar in a frame of its OWN — a 1.0.0 client keeps its cells", async () => {
  // Sequence before 0.6.5 parses a `sheetOp` frame with a union that has no calendar kind, and
  // drops the whole frame when it fails. This delta gathers everything missed into one array.
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    const first = await mate.nextOf("welcome");
    mate.close();

    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 75, 60)] });
    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 61)] });
    pm.send({ t: "sheetOp", ops: [cell("r9", "pct", 10, 62)] });
    await new Promise((r) => setTimeout(r, 80));

    const back = await client("MATE", "mate", first.clock);
    const frames = [await back.nextOf("sheetOp"), await back.nextOf("sheetOp")];
    const kinds = frames.map((f) => f.ops.map((o) => o.kind));
    assert.deepEqual(kinds, [["cell", "cell"], ["resourceCalendar"]], "a calendar was mixed into the cells' frame");
  });
});

test("⚠ a narrowed reader is not sent a calendar over the socket; the member beside them is", async () => {
  await withHost(async ({ pm, client }) => {
    const sub = await client("SUB", "sub");
    await sub.nextOf("welcome");
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 70)] });
    assert.equal((await mate.nextOf("sheetOp")).ops[0]?.kind, "resourceCalendar");
    await sub.expectSilence("sheetOp");
  });
});

// ---------------------------------------------------------------------------
// Recurring-task patterns — Sequence 0.6.5, wire 1.2.0 — over the socket
// ---------------------------------------------------------------------------

const recurrenceOp = (rowId: string, value: Record<string, unknown> | null, ts: number, author = "pm"): SheetOp => ({
  kind: "recurrence",
  sheetId: SHEET,
  rowId,
  value,
  ts,
  author,
});
const WEEKLY = { every: "week", weekdays: [1], start: "2026-11-02", count: 2, occurrences: ["o1", "o2"] };
const childRow = (rowId: string, parentId: string, ts: number): SheetOp => ({
  kind: "row",
  sheetId: SHEET,
  rowId,
  parentId,
  order: "n",
  ts,
  author: "pm",
});

test("⚠⚠ a pattern sent beside its occurrences is RELAYED after them in its own frame, and served to a joiner", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");

    // Sequence sends the rows and cells and then the pattern alone — but a client that mixed them
    // must still not cost a 1.1.0 peer the occurrences.
    pm.send({
      t: "sheetOp",
      ops: [childRow("o1", "r1", 80), childRow("o2", "r1", 80), recurrenceOp("r1", WEEKLY, 81), cell("o1", "pct", 0, 82)],
    });
    const frames = [await mate.nextOf("sheetOp"), await mate.nextOf("sheetOp")];
    assert.deepEqual(
      frames.map((f) => f.ops.map((o) => o.kind)),
      [["row", "row", "cell"], ["recurrence"]],
      "the pattern was mixed in, or went first",
    );
    assert.deepEqual(frames[1]!.ops, [recurrenceOp("r1", WEEKLY, 81)]);
    const state = (await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET];
    assert.deepEqual(state?.recurrences?.map((o) => o.rowId), ["r1"]);
    // …and the joiner after it is served the pattern in the welcome, as `recurrences`.
    const late = await client("LATE", "mate");
    const welcome = await late.nextOf("welcome");
    assert.deepEqual(welcome.snapshot.sheet?.[SHEET]?.recurrences?.map((o) => o.value), [WEEKLY]);
  });
});

test("⚠⚠ a MALFORMED recurrence op is refused as `bad_message`, and nothing is stored or relayed", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [{ ...recurrenceOp("r1", null, 83), value: "weekly" } as unknown as SheetOp] });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    assert.equal(err.fatal, false, "a bad frame must not end the session");
    await mate.expectSilence("sheetOp");
    assert.equal((await manager.get(ROOM)).sheetSnapshot(GRANTS.pm!)[SHEET]?.recurrences, undefined);
  });
});

test("⚠⚠ a reconnect delta puts each pattern in a frame of its OWN — a 1.1.0 client keeps its cells", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    const first = await mate.nextOf("welcome");
    mate.close();

    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 75, 90)] });
    pm.send({ t: "sheetOp", ops: [recurrenceOp("r1", WEEKLY, 91)] });
    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 92)] });
    pm.send({ t: "sheetOp", ops: [cell("r9", "pct", 10, 93)] });
    await new Promise((r) => setTimeout(r, 80));

    const back = await client("MATE", "mate", first.clock);
    const frames = [await back.nextOf("sheetOp"), await back.nextOf("sheetOp"), await back.nextOf("sheetOp")];
    const kinds = frames.map((f) => f.ops.map((o) => o.kind));
    assert.deepEqual(kinds, [["cell", "cell"], ["recurrence"], ["resourceCalendar"]], "a pattern was mixed into the cells' frame");
  });
});

test("⚠ a narrowed reader who CAN see the summary row is still not sent its pattern; the member beside them is", async () => {
  await withHost(async ({ pm, client }) => {
    // `sub` sees r1 — the summary — but not every row or column, so the pattern (which names and
    // dates occurrence rows) is withheld; their own cell on r1 still arrives.
    const sub = await client("SUB", "sub");
    const welcome = await sub.nextOf("welcome");
    assert.equal(welcome.snapshot.sheet?.[SHEET]?.recurrences, undefined);
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [recurrenceOp("r1", WEEKLY, 95)] });
    assert.equal((await mate.nextOf("sheetOp")).ops[0]?.kind, "recurrence");
    // ⚠ Proved by ORDER rather than `expectSilence`: frames arrive in sequence, so if the pattern
    // had been sent to `sub` it would be the first sheetOp they see, ahead of this cell.
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 40, 96)] });
    const first = await sub.nextOf("sheetOp");
    assert.deepEqual(first.ops.map((o) => o.kind), ["cell"], "the narrowed reader was sent the pattern");
    // …and their write of a pattern on the row they see is refused, naming no row.
    sub.send({ t: "sheetOp", ops: [recurrenceOp("r1", null, 97, "sub")] });
    const refused = await sub.nextOf("sheetRefused");
    assert.deepEqual(refused.refused.map((x) => x.reason), ["role"]);
  });
});

// ---------------------------------------------------------------------------
// Column definitions — Sequence 0.6.5's live column sync, wire 1.3.0 — over the socket
// ---------------------------------------------------------------------------

const columnOp = (
  columnId: string,
  value: Record<string, unknown> | null,
  ts: number,
  after?: string | null,
  author = "pm",
): SheetOp => ({
  kind: "column",
  sheetId: SHEET,
  columnId,
  value,
  ...(after !== undefined ? { after } : {}),
  ts,
  author,
});
const DUR = { name: "Duration", type: "duration", options: {} };
const PCT = { name: "% Complete", type: "percent", formula: "=[Duration]@row / 10", options: {} };

test("⚠⚠ column ops are RELAYED in one frame AHEAD of the cells sent beside them, and served to a joiner", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    // A client that mixed them must still have the columns land first, together. (Cells on `dur`,
    // which the PM may write.)
    pm.send({
      t: "sheetOp",
      ops: [cell("r1", "dur", 5, 100), columnOp("dur", DUR, 101, "name"), recurrenceOp("r1", null, 102), columnOp("pct", PCT, 103, "dur")],
    });
    const frames = [await mate.nextOf("sheetOp"), await mate.nextOf("sheetOp"), await mate.nextOf("sheetOp")];
    assert.deepEqual(
      frames.map((f) => f.ops.map((o) => o.kind)),
      [["column", "column"], ["cell"], ["recurrence"]],
      "the columns were mixed in, split, or not first",
    );
    assert.deepEqual(frames[0]!.ops, [columnOp("dur", DUR, 101, "name"), columnOp("pct", PCT, 103, "dur")]);
    const state = (await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET];
    assert.deepEqual(state?.columns?.map((o) => o.columnId), ["dur", "pct"]);
    // …a delete is relayed and kept, and the joiner after it is served it — with no cell for it.
    pm.send({ t: "sheetOp", ops: [columnOp("dur", null, 104)] });
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [columnOp("dur", null, 104)]);
    const late = await client("LATE", "mate");
    const welcome = await late.nextOf("welcome");
    const served = welcome.snapshot.sheet?.[SHEET];
    assert.deepEqual(served?.columns?.map((o) => [o.columnId, o.value === null]), [["dur", true], ["pct", false]]);
    assert.ok((served?.cells ?? []).every((o) => o.columnId !== "dur"), "a deleted column's cell was served");
  });
});

test("⚠⚠ a MALFORMED column op is refused as `bad_message`, and nothing is stored or relayed", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [{ ...columnOp("dur", DUR, 105), after: "" } as unknown as SheetOp] });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    assert.equal(err.fatal, false, "a bad frame must not end the session");
    await mate.expectSilence("sheetOp");
    assert.equal((await manager.get(ROOM)).sheetSnapshot(GRANTS.pm!)[SHEET]?.columns, undefined);
  });
});

test("⚠⚠ a reconnect delta puts every missed column FIRST in one frame, calendars and patterns alone LAST", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    const first = await mate.nextOf("welcome");
    mate.close();

    pm.send({ t: "sheetOp", ops: [cell("r1", "dur", 75, 110)] });
    pm.send({ t: "sheetOp", ops: [recurrenceOp("r1", WEEKLY, 111)] });
    pm.send({ t: "sheetOp", ops: [columnOp("dur", DUR, 112, "name")] });
    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 113)] });
    pm.send({ t: "sheetOp", ops: [cell("r9", "pct", 10, 114)] });
    pm.send({ t: "sheetOp", ops: [columnOp("pct", PCT, 115, "dur")] });
    await new Promise((r) => setTimeout(r, 80));

    const back = await client("MATE", "mate", first.clock);
    const frames = [
      await back.nextOf("sheetOp"),
      await back.nextOf("sheetOp"),
      await back.nextOf("sheetOp"),
      await back.nextOf("sheetOp"),
    ];
    assert.deepEqual(
      frames.map((f) => f.ops.map((o) => o.kind)),
      [["column", "column"], ["cell", "cell"], ["recurrence"], ["resourceCalendar"]],
      "the delta did not lead with the columns",
    );
  });
});

test("⚠⚠ a column-narrowed reader: a hidden column is never sent, `after` is rewritten, the formula withheld — and they may not write one", async () => {
  await withHost(async ({ pm, client }) => {
    // `sub` sees columns name and pct. Duration is hidden from them.
    const sub = await client("SUB", "sub");
    const welcome = await sub.nextOf("welcome");
    assert.equal(welcome.snapshot.sheet?.[SHEET]?.columns, undefined);
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");

    pm.send({ t: "sheetOp", ops: [columnOp("dur", DUR, 120, "name")] });
    pm.send({ t: "sheetOp", ops: [columnOp("pct", PCT, 121, "dur")] });
    // The member gets both, whole.
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [columnOp("dur", DUR, 120, "name")]);
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [columnOp("pct", PCT, 121, "dur")]);
    // ⚠ Proved by ORDER: had Duration been sent to `sub`, it would be the first sheetOp they see.
    const first = await sub.nextOf("sheetOp");
    const { formula: _f, ...pctWithoutFormula } = PCT;
    assert.deepEqual(first.ops, [columnOp("pct", pctWithoutFormula, 121, "name")], "hidden column leaked, or not redacted");
    assert.ok(!JSON.stringify(first).includes("dur") && !JSON.stringify(first).includes("Duration"));
    // …and a column write from them is refused `role`, whether the column is in view or not.
    sub.send({ t: "sheetOp", ops: [columnOp("pct", null, 122, undefined, "sub"), columnOp("c_mine", DUR, 123, "pct", "sub")] });
    const refused = await sub.nextOf("sheetRefused");
    assert.deepEqual(refused.refused.map((x) => x.reason), ["role", "role"]);
  });
});

test("⚠ deleting a declared-derived column over the socket is refused `derived-column`, back to the author only", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [columnOp("start", null, 130)] });
    const refused = await pm.nextOf("sheetRefused");
    assert.deepEqual(refused.refused.map((x) => x.reason), ["derived-column"]);
    await mate.expectSilence("sheetOp");
  });
});

test("⚠⚠ a cell for a DELETED column is refused `column-deleted` back to its author and relayed to nobody; a newer add lifts it", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [columnOp("dur", DUR, 140, "name")] });
    await mate.nextOf("sheetOp");
    pm.send({ t: "sheetOp", ops: [columnOp("dur", null, 141)] });
    await mate.nextOf("sheetOp");

    pm.send({ t: "sheetOp", ops: [cell("r1", "dur", 3, 142)] });
    const refused = await pm.nextOf("sheetRefused");
    assert.deepEqual(refused.refused.map((x) => x.reason), ["column-deleted"]);
    const room = await manager.get(ROOM);
    assert.ok(room.persistedSnapshot().sheet![SHEET]!.cells.every((o) => o.columnId !== "dur"), "the refused cell was stored");

    // The control: re-added, the column takes the same write and the peer is sent it.
    // ⚠ Proved by ORDER rather than `expectSilence` (whose timed-out waiter would swallow the next
    // frame): had the refused cell been relayed, it would be the mate's next sheetOp, not the add.
    pm.send({ t: "sheetOp", ops: [columnOp("dur", DUR, 143, "name")] });
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [columnOp("dur", DUR, 143, "name")], "the refused cell was relayed");
    pm.send({ t: "sheetOp", ops: [cell("r1", "dur", 3, 144)] });
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [cell("r1", "dur", 3, 144)]);
  });
});

// ---------------------------------------------------------------------------
// Shared scenarios (Sequence 0.6.6, wire 1.4.0)
// ---------------------------------------------------------------------------

const scenarioOp = (
  part: number,
  value: Record<string, unknown> | null,
  ts: number,
  author = "pm#s1",
  scenarioId = "scn_1",
): SheetOp => ({ kind: "scenario", sheetId: SHEET, scenarioId, part, value, ts, author });
const scnHeader = (sharedBy: string, parts: string[] = ["a1"]) => ({
  v: 1,
  name: "Late steel",
  note: "",
  createdAt: "2026-10-20",
  createdBy: sharedBy,
  sharedBy,
  sharedByName: sharedBy,
  sharedAt: 1,
  columns: [],
  schedule: {},
  recurrences: {},
  parts,
});
const scnPart = (rev: string) => ({ rev, rows: [{ id: "r1", cells: { dur: "5d" } }] });
const tag = (o: SheetOp) => (o.kind === "scenario" ? `scenario:${o.part}` : o.kind);

test("the limits Sequence's scenario parts are cut to fit: a 512 KiB frame, 500 ops a batch, 200 ops a second", () => {
  // ⚠ Sequence's `SCENARIO_OP_MAX_BYTES` (256 KiB) is HALF the first; its outbox paces to the other two.
  assert.deepEqual(DEFAULT_LIMITS, { maxMessageBytes: 512 * 1024, maxOpsPerBatch: 500, maxOpsPerSecond: 200 });
});

test("⚠⚠ scenario parts are RELAYED each in a frame of their own, after the cells sent beside them, and served to a joiner", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(1, scnPart("a1"), 200), cell("r1", "dur", 5, 201), scenarioOp(0, scnHeader("pm"), 202)] });
    const frames = [await mate.nextOf("sheetOp"), await mate.nextOf("sheetOp"), await mate.nextOf("sheetOp")];
    assert.deepEqual(frames.map((f) => f.ops.map(tag)), [["cell"], ["scenario:1"], ["scenario:0"]], "the parts were mixed in, or not last");
    // …an unshare is relayed and kept, and a joiner after it is served the null header and no cleared part.
    pm.send({ t: "sheetOp", ops: [scenarioOp(0, null, 203), scenarioOp(1, null, 204)] });
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [scenarioOp(0, null, 203)]);
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [scenarioOp(1, null, 204)]);
    const late = await client("LATE", "mate");
    const served = (await late.nextOf("welcome")).snapshot.sheet?.[SHEET];
    assert.deepEqual(served?.scenarios, [scenarioOp(0, null, 203)]);
    assert.equal((await manager.get(ROOM)).persistedSnapshot().sheet![SHEET]!.scenarios!.length, 2);
  });
});

test("⚠⚠ a MALFORMED scenario op is refused as `bad_message`, and nothing is stored or relayed", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(-1, scnHeader("pm"), 210)] });
    const err = await pm.nextOf("error");
    assert.equal(err.code, "bad_message");
    assert.equal(err.fatal, false, "a bad frame must not end the session");
    await mate.expectSilence("sheetOp");
    assert.equal((await manager.get(ROOM)).sheetSnapshot(GRANTS.pm!)[SHEET]?.scenarios, undefined);
  });
});

test("⚠⚠ a reconnect delta: each missed scenario part alone and LAST — and only the NEWEST of each part", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    const first = await mate.nextOf("welcome");
    mate.close();

    pm.send({ t: "sheetOp", ops: [scenarioOp(1, scnPart("a1"), 220), scenarioOp(0, scnHeader("pm", ["a1"]), 221)] });
    pm.send({ t: "sheetOp", ops: [cell("r1", "dur", 7, 222)] });
    // Three more edits of the shared scenario while the mate is away.
    for (let i = 2; i <= 4; i++) {
      pm.send({ t: "sheetOp", ops: [scenarioOp(1, scnPart(`a${i}`), 220 + 3 * i), scenarioOp(0, scnHeader("pm", [`a${i}`]), 221 + 3 * i)] });
    }
    pm.send({ t: "sheetOp", ops: [calendarOp("res_alice", LEAVE, 240)] });
    pm.send({ t: "sheetOp", ops: [cell("r9", "pct", 10, 241)] });
    await new Promise((r) => setTimeout(r, 80));

    const back = await client("MATE", "mate", first.clock);
    const frames = [await back.nextOf("sheetOp"), await back.nextOf("sheetOp"), await back.nextOf("sheetOp"), await back.nextOf("sheetOp")];
    assert.deepEqual(frames.map((f) => f.ops.map(tag)), [["cell", "cell"], ["scenario:1"], ["scenario:0"], ["resourceCalendar"]]);
    assert.deepEqual(frames[1]!.ops, [scenarioOp(1, scnPart("a4"), 232)], "the delta replayed a superseded part");
    assert.deepEqual(frames[2]!.ops, [scenarioOp(0, scnHeader("pm", ["a4"]), 233)]);
    await back.expectSilence("sheetOp");
  });
});

test("⚠⚠ a COLUMN-narrowed reader with every row is never sent a scenario, may not share one (`role`), nor see its thread", async () => {
  await withHost(async ({ pm, client }) => {
    const cols = await client("COLS", "colsonly");
    await cols.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(1, scnPart("a1"), 250), scenarioOp(0, scnHeader("pm"), 251)] });
    pm.send({ t: "commentOp", ops: [postOp("c_scn", "scenario:scn_1", 252)] });
    pm.send({ t: "sheetOp", ops: [cell("r1", "pct", 50, 253)] });
    pm.send({ t: "commentOp", ops: [postOp("c_row", "r1", 254)] });
    // ⚠ Proved by ORDER: had the scenario or its thread been sent, it would come first.
    assert.deepEqual((await cols.nextOf("sheetOp")).ops, [cell("r1", "pct", 50, 253)], "a scenario part reached a column-narrowed reader");
    assert.deepEqual((await cols.nextOf("commentOp")).ops.map((o) => o.commentId), ["c_row"], "a scenario thread reached them");
    // Joining again: no scenarios key, and no thread in the hydration.
    const again = await client("COLS2", "colsonly");
    const welcome = await again.nextOf("welcome");
    assert.equal(welcome.snapshot.sheet?.[SHEET]?.scenarios, undefined);
    assert.deepEqual((await again.nextOf("commentOp")).ops.map((o) => o.commentId), ["c_row"]);
    // Writing: a share of their own is `role`; a post into the thread is `row`.
    cols.send({ t: "sheetOp", ops: [scenarioOp(0, scnHeader("colsonly"), 255, "colsonly#s1", "scn_mine")] });
    assert.deepEqual((await cols.nextOf("sheetRefused")).refused.map((x) => x.reason), ["role"]);
    cols.send({ t: "commentOp", ops: [postOp("c_mine", "scenario:scn_1", 256, "colsonly")] });
    assert.deepEqual((await cols.nextOf("commentRefused")).refused.map((x) => x.reason), ["row"]);
  });
});

test("⚠⚠ not-sharer: a colleague's edit or unshare of a shared scenario goes back to them alone, relayed to nobody", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    const other = await client("OTHER", "mate");
    await other.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(0, scnHeader("pm"), 260)] });
    await mate.nextOf("sheetOp");
    await other.nextOf("sheetOp");
    mate.send({ t: "sheetOp", ops: [scenarioOp(0, null, 261, "mate#s1"), scenarioOp(1, scnPart("mine"), 262, "mate#s1")] });
    assert.deepEqual((await mate.nextOf("sheetRefused")).refused.map((x) => x.reason), ["not-sharer", "not-sharer"]);
    // ⚠ Proved by order: the next thing the other member sees is the sharer's own edit.
    pm.send({ t: "sheetOp", ops: [scenarioOp(1, scnPart("a2"), 263)] });
    assert.deepEqual((await other.nextOf("sheetOp")).ops, [scenarioOp(1, scnPart("a2"), 263)], "a refused write was relayed");
  });
});

test("⚠ too-large: a part that fits the frame but not the room is refused back to its author; a Sequence-sized one is relayed", async () => {
  await withHost(async ({ pm, client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(1, { rev: "big", rows: [], pad: "x".repeat(460 * 1024) }, 270)] });
    assert.deepEqual((await pm.nextOf("sheetRefused")).refused.map((x) => x.reason), ["too-large"]);
    const sized = scenarioOp(1, { rev: "ok", rows: [], pad: "x".repeat(255 * 1024) }, 271);
    pm.send({ t: "sheetOp", ops: [sized] });
    assert.deepEqual((await mate.nextOf("sheetOp")).ops, [sized], "the refused part was relayed, or the sized one was not");
  });
});

test("⚠ a frame over the 512 KiB limit CLOSES the socket (1009) — why Sequence cuts a scenario into parts", async () => {
  await withHost(async ({ client }) => {
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    const ws = (mate as unknown as { ws: WebSocket }).ws;
    const closed = new Promise<number>((r) => ws.once("close", (code: number) => r(code)));
    mate.send({ t: "sheetOp", ops: [scenarioOp(1, { rev: "huge", rows: [], pad: "x".repeat(600 * 1024) }, 280, "mate#s1")] });
    assert.equal(await closed, 1009);
  });
});

test("⚠⚠ a VOUCHED identity is what the sharer is checked against: a forged author does not pass — the unvouched fallback is the author's word", async () => {
  await withHost(async ({ manager, pm, client }) => {
    const forger = await client("FORGER", "forger"); // vouched as "bob"
    await forger.nextOf("welcome");
    pm.send({ t: "sheetOp", ops: [scenarioOp(0, scnHeader("pm"), 290)] });
    await forger.nextOf("sheetOp");
    // Bob writes as "pm#s1" — the PM's own author string.
    forger.send({ t: "sheetOp", ops: [scenarioOp(0, null, 291, "pm#s1")] });
    assert.deepEqual((await forger.nextOf("sheetRefused")).refused.map((x) => x.reason), ["not-sharer"]);
    assert.notEqual((await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET]?.scenarios?.[0]?.value, null);
    // Bob may share in his OWN (vouched) name, whatever author he writes.
    forger.send({ t: "sheetOp", ops: [scenarioOp(0, scnHeader("bob"), 292, "anything#s1", "scn_bob")] });
    await forger.expectSilence("sheetRefused");
    assert.equal(
      (await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET]?.scenarios?.find((o) => o.scenarioId === "scn_bob")?.value?.sharedBy,
      "bob",
    );
    // ⚠ The control, and the documented limit: with NO vouched identity the room has only the
    // author's word, so the same forgery from an unvouched member is believed.
    const mate = await client("MATE", "mate");
    await mate.nextOf("welcome");
    mate.send({ t: "sheetOp", ops: [scenarioOp(0, null, 293, "pm#s1")] });
    await mate.expectSilence("sheetRefused");
    assert.equal((await manager.get(ROOM)).sheetSnapshot(GRANTS.mate!)[SHEET]?.scenarios?.find((o) => o.scenarioId === "scn_1")?.value, null);
  });
});
