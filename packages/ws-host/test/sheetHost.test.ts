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
import { attachWsHost, type Authorizer } from "../src/host.ts";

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
};

async function startHost(): Promise<{ url: string; manager: RoomManager; stop: () => Promise<void> }> {
  const saved = new Map<string, never>();
  const manager = new RoomManager(
    { loadSnapshot: async () => null, saveSnapshot: async () => void saved },
    { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 },
  );
  const authorize: Authorizer = (hello) => {
    const grant = GRANTS[hello.identity ?? ""];
    return grant ? { ok: true, role: "editor", grant } : { ok: true, role: "editor" };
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
