/**
 * The WebSocket binding that turns `sync-core` into a running server. Shared by
 * BOTH room hosts (self-hosted + cloud session-server) — they differ only in the
 * `authorize` callback (self-hosted checks a room CODE; cloud checks a seat
 * ticket + meters seats) and the `RoomStore` behind the manager.
 *
 * Responsibilities: WS upgrade, per-connection `Connection` adapter, the `hello`
 * handshake (protocol + schema + auth), routing `op`/`presence`/`ping`, presence
 * fan-out, heartbeat, and clean teardown (including seat release via the
 * authorizer's `onClose`).
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { Server as HttpServer } from "node:http";
import {
  ClientMsgSchema,
  PROTOCOL_VERSION,
  schemaCompatible,
  parseRoomId,
  expectedSchemaFor,
  canWrite,
  narrowHistory,
  roleCanWrite,
  type ChatMessage,
  type ClientProduct,
  type CommentOp,
  type HistoryEntry,
  type ServerMsg,
  type Presence,
  type ErrorCode,
  type Grant,
  type Role,
} from "@amalgative/protocol";
import { sheetOpFrames, type Connection, type RoomManager } from "@amalgative/sync-core";

export interface ChatPersistence {
  appendChatMessage(msg: ChatMessage): Promise<void>;
  listChatMessages(
    room: string,
    opts?: { before?: number; limit?: number },
  ): Promise<{ messages: ChatMessage[]; hasMore: boolean }>;
}

function asChatPersistence(s: unknown): ChatPersistence | undefined {
  if (
    typeof s === "object" &&
    s !== null &&
    typeof (s as ChatPersistence).appendChatMessage === "function" &&
    typeof (s as ChatPersistence).listChatMessages === "function"
  ) {
    return s as ChatPersistence;
  }
  return undefined;
}

export interface SheetHistoryPersistence {
  historyFor(
    roomId: string,
    opts?: { sheetId?: string; limit?: number; before?: number },
  ): Promise<{ entries: HistoryEntry[]; total: number }>;
}

function asSheetHistoryPersistence(s: unknown): SheetHistoryPersistence | undefined {
  if (typeof s === "object" && s !== null && typeof (s as SheetHistoryPersistence).historyFor === "function") {
    return s as SheetHistoryPersistence;
  }
  return undefined;
}

/** What a client's `hello` resolved to once parsed. */
export interface RoomRef {
  room: string;
  scope: "doc" | "project";
  projectId: string;
  docId?: string;
}

export type AuthResult =
  | {
      ok: true;
      onClose?: () => void;
      role?: Role;
      /**
       * This reader's sheet grant — `amalgative_manage` invariant 6.
       *
       * ⚠ **The authorizer is the right place for it, and `ws-host` is not.**
       * Resolving a grant means reading the sheet's rows and columns and this
       * reader's dynamic views (§14.2) — storage work, which each app already does
       * and this package deliberately cannot. `setSheetGrant` has the same seam on
       * the room for the same reason.
       *
       * ⚠ **Omitting it is not "no restrictions", it is DENY_ALL.** A doc-room
       * authorizer leaves it undefined and nothing changes, because a markup room
       * has no sheet surface to reach. A Manage authorizer that forgot it produces a
       * reader who sees nothing and says so — never one who silently receives a
       * programme.
       */
      grant?: Grant;
      /**
       * Whatever the APP needs to remember about this connection, handed back to
       * `onJoin`. Opaque to this package, deliberately — a Huddle attaches who the person
       * is and their role; another app attaches something else, and ws-host never reads it.
       */
      context?: unknown;
      /**
       * The joiner's identity AS THE AUTHORIZER VOUCHES FOR IT — e.g. read from a ticket the
       * control plane signed. Handed to `Room.applySheetOps`, where a shared scenario's sharer
       * check (Sequence 0.6.6, `not-sharer`) compares it with the header's `sharedBy`.
       *
       * ⚠⚠ **Only something the authorizer VERIFIED.** Echoing `hello.identity` back here would
       * dress a client's word up as a check. Omitted, the room falls back to the person each op's
       * own `author` names — client-declared, which keeps honest clients apart and stops no forger.
       * ⚠ It must be the same string Sequence writes as `sharedBy` (the identity before the
       * author's `#session` suffix), or every share from that connection is refused `not-sharer`.
       */
      identity?: string;
    }
  | { ok: false; code: ErrorCode; message: string };

/** Per-join gate. Self-hosted verifies a room code + membership; cloud verifies a
 *  seat ticket. May return the joiner's `role` — a read-only role can't send ops. */
export type Authorizer = (
  hello: { token: string; clientId: string; presence: Presence; identity?: string; product?: ClientProduct },
  ref: RoomRef,
) => Promise<AuthResult> | AuthResult;

/** Abuse limits enforced per connection. */
export interface WsLimits {
  /** Max bytes for a single WS frame (the `ws` lib closes 1009 over this). */
  maxMessageBytes: number;
  /** Max ops in one `op` message. */
  maxOpsPerBatch: number;
  /** Sustained ops/sec (token bucket; burst = this value). */
  maxOpsPerSecond: number;
}

/**
 * The most history entries one reply carries — §13.4.
 *
 * ⚠ **A ceiling, not a default a client can raise.** `sheetHistoryReq.limit` is
 * clamped to this: a client naming its own page size is a client naming how much
 * memory the server spends on it, and a room's record is unbounded by design.
 */
export const HISTORY_PAGE = 500;

export const DEFAULT_LIMITS: WsLimits = {
  maxMessageBytes: 512 * 1024,
  maxOpsPerBatch: 500,
  maxOpsPerSecond: 200,
};

export interface WsHostOptions {
  manager: RoomManager;
  authorize: Authorizer;
  chatStore?: ChatPersistence;
  /** Heartbeat interval (ms). 0 disables. */
  heartbeatMs?: number;
  path?: string;
  /** Per-connection abuse limits (merged over DEFAULT_LIMITS). */
  limits?: Partial<WsLimits>;
  /**
   * May this room take writes RIGHT NOW? Consulted on every op batch, after the role
   * check. Return null to allow, or the refusal to send (non-fatal).
   *
   * ⚠⚠ Why a per-batch hook and not the handshake: the role is decided once, when a
   * connection joins, but a Huddle document can be LOCKED — or the whole Huddle frozen by
   * a finish — while people are connected. A check made only at join would let a live
   * connection keep writing into a document its host has closed (docs/HUDDLE.md §A5, §A6).
   * ⚠ A hook, not Huddle logic, so this package stays storage-free; the app answers it.
   */
  /**
   * Called once a connection has JOINED (after `welcome`), with a way to send it frames
   * and the `context` its authorizer attached. Return a function to be called when it
   * leaves.
   *
   * ⚠ Why the app needs this: some state is not in the room's op-log — a Huddle's document
   * list, statuses, attendees — and has to reach each connection, per connection, as it
   * changes. Each person's view differs (a removed document is listed for Manage and not
   * for Markup), so a room-wide broadcast would be wrong. Called only on a successful join.
   */
  onJoin?: (roomId: string, peer: { clientId: string; send(msg: ServerMsg): void }, context: unknown) => (() => void) | void;
  /**
   * May this room take a WRITE of this kind right now? `null` = yes. Asked for EVERY
   * frame that changes room state — `op`, `sheetOp`, `commentOp`, `sheetColumns`,
   * `draftPush`, `draftBranch`, `draftIdReq` — per frame, so a change of state (a lock,
   * a finish) reaches connections that are already open.
   *
   * ⚠⚠ Every write frame, not just `op`. It was asked only for `op` at first, so a
   * `sheetOp` or `commentOp` sent into a LOCKED Huddle document — or into its control
   * room — was applied and persisted as if no gate existed. A new write frame must be
   * added here too; `writeGateCoverage.test.ts` fails when one is not.
   */
  writeGate?: (roomId: string, kind: WriteKind, context: unknown) => Promise<{ code: ErrorCode; message: string } | null> | { code: ErrorCode; message: string } | null;

  /**
   * The LAST word on an `op`, asked SYNCHRONOUSLY immediately before it is applied — no
   * `await` between this answer and `applyOps`. `null` = apply it.
   *
   * ⚠⚠ Why a second, synchronous gate: `writeGate` is async (it reads the store), so an
   * op can pass it and then wait a few microtasks before applying. A Huddle's FINISH
   * freezes each document by snapshotting it; an op that passed the async gate before the
   * freeze and applied after the snapshot would be IN the room but NOT in the round's
   * archive. Checked here, with nothing in between, an op is either applied before the
   * freeze flag is set — and so is in the snapshot taken after it — or refused.
   */
  writeGateNow?: (roomId: string, kind: WriteKind) => { code: ErrorCode; message: string } | null;

  /**
   * Told AFTER a joined connection changed something others can count: markups it sent
   * were applied (`op`, only when at least one won its LWW race), or it moved (`presence`).
   * With the same `context` `onJoin` received.
   *
   * ⚠ A trigger, never a payload: the app reads the room's own state afterwards
   * (`RoomManager.liveCounts`), so there is one truth and this hook cannot disagree with
   * it. ⚠ Called synchronously and must not throw — it runs inside the message handler,
   * and presence arrives at the cursor's rate, so an app coalesces here rather than work.
   * Added for a Huddle's §63.5 counts (markups per document, who is looking at what).
   */
  onActivity?: (roomId: string, clientId: string, kind: "op" | "presence", context: unknown) => void;
  /**
   * Optional domain event stream fired after state-mutating frames succeed
   * (chat messages, comments, Draft pushes, Draft branches). Listener errors are
   * isolated and never interrupt WebSocket delivery.
   */
  onDomainEvent?: RoomDomainEventListener;
}

/** Semantic room events emitted for external activity feeds or mention routers. */
export type RoomDomainEvent =
  | { kind: "chat.message"; roomId: string; at: number; actor: string; message: ChatMessage }
  | { kind: "comment.ops"; roomId: string; at: number; actor: string; ops: readonly CommentOp[] }
  | { kind: "draft.push"; roomId: string; at: number; actor: string; branch: string; count: number; head: number }
  | { kind: "draft.branch"; roomId: string; at: number; actor: string; branch: string; from: string; forkSeq: number };

export type RoomDomainEventListener = (event: RoomDomainEvent) => void;

/** The frames `writeGate` is asked about. */
export const WRITE_KINDS = ["op", "sheetOp", "commentOp", "sheetColumns", "draftPush", "draftBranch", "draftIdReq", "chatSend"] as const;
export type WriteKind = (typeof WRITE_KINDS)[number];

/** A ws WebSocket presented to sync-core as a Connection. */
class WsConnection implements Connection {
  private _id = "";
  private readonly ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
  }
  get id(): string {
    return this._id;
  }
  setId(id: string): void {
    this._id = id;
  }
  send(msg: ServerMsg): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }
  close(reason?: string): void {
    try {
      this.ws.close(1000, reason);
    } catch {
      /* already closing */
    }
  }
}

function sendError(conn: Connection, code: ErrorCode, message: string, fatal = false): void {
  conn.send({ t: "error", code, message, fatal });
  // A fatal error ends the connection — nothing more will be accepted on it.
  if (fatal) conn.close(code);
}

/** Attach the collaboration protocol to an existing HTTP server. */
export function attachWsHost(server: HttpServer, opts: WsHostOptions): WebSocketServer {
  const { manager, authorize } = opts;
  const chatStore = opts.chatStore ?? asChatPersistence(manager.getPersistence?.());
  const historyStore = asSheetHistoryPersistence(manager.getPersistence?.());
  const limits: WsLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const emitDomainEvent = (ev: RoomDomainEvent): void => {
    if (!opts.onDomainEvent) return;
    try {
      opts.onDomainEvent(ev);
    } catch {
      /* Listener errors must never disrupt WebSocket delivery. */
    }
  };
  const wss = new WebSocketServer({ server, path: opts.path, maxPayload: limits.maxMessageBytes });
  const alive = new WeakMap<WebSocket, boolean>();

  wss.on("connection", (ws: WebSocket) => {
    const conn = new WsConnection(ws);
    let roomId: string | null = null;
    let joined = false;
    let onClose: (() => void) | undefined;
    /** What the authorizer attached for the app, and the app's cleanup when this connection leaves. */
    let joinContext: unknown;
    let onLeave: (() => void) | undefined;
    let canWriteOps = true; // downgraded for read-only roles (viewer/commenter)
    /**
     * The joiner's stable identity, when it sent one — attribution for a Draft
     * branch. ⚠ Taken from the validated `hello` and never from a later frame: a
     * per-message author field would be a client naming who it is on every push.
     */
    let identity: string | undefined;
    /**
     * The identity the AUTHORIZER vouched for (`AuthResult.identity`), when it did — never the
     * client's `hello.identity`. What a shared scenario's sharer check is asked against.
     */
    let verifiedIdentity: string | undefined;
    let lastPresence: Presence | null = null;
    // Token bucket for op rate limiting (burst = maxOpsPerSecond).
    let tokens = limits.maxOpsPerSecond;
    let lastRefill = Date.now();
    alive.set(ws, true);

    ws.on("pong", () => alive.set(ws, true));

    /**
     * ⚠ **Messages are handled ONE AT A TIME, in order.**
     *
     * The handler is `async` and the `hello` branch awaits — the room load, the
     * snapshot, the grant. `joined` is only true at the END of that. So a client
     * that sent anything immediately after `hello` had its second frame handled
     * while the first was still awaiting, fell through to the bottom guard, and was
     * killed with a **fatal** `send hello first`.
     *
     * ⚠ **That is not a hypothetical, and it was not new.** The transport flushes
     * its queued ops the instant `hello` goes out, so any client reconnecting with
     * offline edits (A16's whole point) was racing it. It surfaced 2026-07-30 when
     * a client began declaring A5's derived columns on join and every connection
     * died — the same race, one frame earlier and every single time.
     *
     * Chaining on a promise makes the socket what a reader already assumes it is: a
     * stream of frames in the order they were sent.
     */
    let inFlight: Promise<void> = Promise.resolve();
    ws.on("message", (data) => {
      inFlight = inFlight.then(() => handleMessage(data)).catch(() => {});
    });

    const handleMessage = async (data: { toString(): string }): Promise<void> => {
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return sendError(conn, "bad_message", "invalid JSON");
      }
      const parsed = ClientMsgSchema.safeParse(json);
      if (!parsed.success) return sendError(conn, "bad_message", parsed.error.message);
      const msg = parsed.data;

      if (msg.t === "hello") {
        if (joined) return; // one hello per connection
        if (msg.protocol !== PROTOCOL_VERSION) {
          return sendError(conn, "bad_message", `protocol ${PROTOCOL_VERSION} required`, true);
        }
        if (!schemaCompatible(msg.schemaVersion, msg.product, msg.productSchemaVersion)) {
          const expected = expectedSchemaFor(msg.product);
          return sendError(conn, "schema_mismatch", `server ${msg.product ?? "room"} schema ${expected}`, true);
        }
        const idParts = parseRoomId(msg.room);
        if (!idParts) return sendError(conn, "bad_message", `bad room id: ${msg.room}`, true);
        const ref: RoomRef = { room: msg.room, ...idParts };

        /**
         * ⚠ **An authorizer that THROWS must refuse the connection, not leave it
         * open.** Without this the rejected promise escapes the `message` handler,
         * nothing is ever sent, and the client waits for a `welcome` that will
         * never come — a hang rather than a failure, on every connection, for as
         * long as whatever broke stays broken.
         *
         * Found on 2026-07-30 by driving it: a self-hosted authorizer that had
         * started reading a permission store was handed an `undefined` workspace
         * id by a test fixture, sqlite threw, and the whole test FILE hung with no
         * output. A resolving authorizer is now real work — a store read — so this
         * stopped being theoretical the moment `AuthResult.grant` got a producer.
         *
         * ⚠ **Fails closed**, obviously: an authorizer that could not answer has
         * not said yes.
         */
        let auth: AuthResult;
        try {
          auth = await authorize(
            { token: msg.token, clientId: msg.clientId, presence: msg.presence, identity: msg.identity, product: msg.product },
            ref,
          );
        } catch (e) {
          return sendError(
            conn,
            "unauthorized",
            e instanceof Error ? `authorization failed: ${e.message}` : "authorization failed",
            true,
          );
        }
        if (!auth.ok) return sendError(conn, auth.code, auth.message, true);
        onClose = auth.onClose;
        joinContext = auth.context;
        if (auth.role) canWriteOps = canWrite(auth.role);

        identity = auth.identity ?? msg.identity;
        verifiedIdentity = auth.identity;
        lastPresence = msg.presence;
        conn.setId(msg.clientId);
        roomId = msg.room;
        const room = await manager.get(roomId);
        try {
          // ⚠ **The grant goes in BEFORE `join`, and the order is load-bearing.**
          // `join` computes the roster that goes straight into the `welcome` frame,
          // and `Room.rosterFor` narrows it by this member's grant — so a grant set
          // afterwards would let the joiner's very first frame carry the whole room
          // (or, with an empty grant map, carry it because the room did not yet look
          // like a sheet room at all).
          //
          // ⚠ Asserted by "a member WITH `seesRoster` sees the team in their own
          // welcome" in `sheetHost.test.ts` — and that test exists because a mutation
          // showed the rest of the file did NOT catch this. The dynamic-view roster
          // test passes either way, since `DENY_ALL` and a roster-less grant both
          // produce a self-only roster; only a grant that should see the team can
          // tell the two apart.
          if (auth.grant) room.setSheetGrant(msg.clientId, auth.grant);
          const res = room.join(conn, msg.presence, msg.since);
          if (res.kind === "welcome") {
            // ⚠ The NARROWED sheet state, and never `persistedSnapshot()` — that
            // one is the whole programme with no grant applied, and this is the
            // socket its warning is about.
            const snapshot = auth.grant
              ? { ...res.snapshot, sheet: room.sheetSnapshot(auth.grant) }
              : res.snapshot;
            conn.send({ t: "welcome", clientId: msg.clientId, snapshot, members: res.members, clock: res.clock });
          } else {
            conn.send({ t: "op", ops: res.ops, from: "server", clock: res.clock });
            // ⚠ The sheet half of the reconnect delta, narrowed the same way. Without
            // it a Manage client that reconnected inside the op-log window would
            // replay every markup op it missed and none of its sheet ops — and,
            // believing itself caught up, would never ask for a snapshot.
            if (auth.grant) {
              const sheetOps = room.sheetOpsSince(msg.since ?? 0, auth.grant);
              // ⚠⚠ Calendars (wire 1.1.0) and recurrences (wire 1.2.0) each in a frame of their
              // OWN — `sheetOpFrames`. This delta gathers every op the client missed into one
              // array, and a Sequence build that predates a kind drops a whole frame naming it:
              // one colleague's leave, or one task's repeat pattern, would have cost that client
              // every cell edited while it was away. ⚠ Column definitions (wire 1.3.0) all in ONE
              // frame, FIRST, so a column added or deleted while the client was away is known
              // before the cells written to it. ⚠ Each shared scenario's part (wire 1.4.0) alone
              // too, last — two of them could pass the 512 KiB frame limit, which CLOSES the socket.
              for (const ops of sheetOpFrames(sheetOps)) {
                conn.send({ t: "sheetOp", ops, from: "server", clock: res.clock });
              }
            }
          }
          /**
           * §13.1's comments this reader may see — the same on BOTH paths.
           *
           * ⚠⚠ **Without this a joiner sees an empty thread on every row**, however
           * long the conversation has been going. `Room.commentStateFor` existed,
           * narrowed correctly and was tested from the day the room learned about
           * comments, and **nothing ever called it**.
           *
           * ⚠ **Sent AFTER the welcome, never inside it.** The snapshot in a
           * `welcome` is the room's unnarrowed state; comments belong to the
           * per-reader path, and `RoomSnapshot.comments` is the PERSISTENCE shape
           * whose own schema says it must not reach a socket. Reusing the ordinary
           * `commentOp` broadcast means no new frame, and Manage already applies it.
           *
           * ⚠ **After the SHEET state too, and that ordering matters**: a comment
           * names a row, and Manage drops an op for a row it does not hold.
           *
           * ⚠ **The delta path gets the WHOLE state, not a delta**, because there is
           * no comment op-log to replay from. That is deliberate and it is safe: the
           * ops are stamped, so anything the client already has loses LWW and is
           * discarded. The cost is re-sending a room's comments on every reconnect,
           * which is the honest trade until a comment op-log exists — and far better
           * than the alternative, which is silently losing every comment written
           * while a client was away.
           */
          if (auth.grant) {
            const comments = room.commentStateFor(msg.clientId);
            // ⚠ Nothing at all when there is nothing to send. An empty frame would
            // still say "something happened somewhere you cannot see".
            if (comments.length > 0) {
              conn.send({ t: "commentOp", ops: comments, from: "server", clock: res.clock });
            }
          }
          /**
           * The branch registry, for a joiner to a Draft room.
           *
           * ⚠⚠ **Without this a joiner cannot NAME a branch, so it cannot pull one** —
           * and `draftPull` is the only way to get a drawing's history. This is the
           * defect the comment block above records, one product over: a room method
           * that is correct, tested, and never called. It was written here at the
           * same time as the method, deliberately, rather than found later.
           *
           * ⚠ **On BOTH paths**, like comments: branches are not in the op-log, so a
           * client reconnecting inside the delta window would otherwise never hear
           * about a branch created while it was away.
           *
           * ⚠ **Only for a room that IS a Draft room.** An editor or Manage client
           * would receive a frame naming a trunk that means nothing to it.
           */
          if (room.draftInUse) {
            conn.send({ t: "draftBranches", branches: room.draftBranches() });
          }
          joined = true;
          room.broadcastPresence(); // tell everyone (incl. the joiner) the new roster
          /* ⚠ After `welcome`, so an app frame can never arrive before the room itself. */
          onLeave = opts.onJoin?.(roomId, { clientId: msg.clientId, send: (m) => conn.send(m) }, joinContext) ?? undefined;
        } catch (e) {
          onClose?.();
          return sendError(conn, "room_full", e instanceof Error ? e.message : "join failed", true);
        }
        return;
      }

      if (!joined || !roomId) return sendError(conn, "unauthorized", "send hello first", true);
      const room = await manager.get(roomId);

      switch (msg.t) {
        case "op": {
          if (!canWriteOps) return sendError(conn, "unauthorized", "your role is read-only");
          const gated = await opts.writeGate?.(roomId, "op", joinContext);
          if (gated) return sendError(conn, gated.code, gated.message);
          if (msg.ops.length > limits.maxOpsPerBatch) {
            return sendError(conn, "bad_message", `batch too large (max ${limits.maxOpsPerBatch})`);
          }
          // Refill the bucket, then spend one token per op.
          const now = Date.now();
          tokens = Math.min(
            limits.maxOpsPerSecond,
            tokens + ((now - lastRefill) / 1000) * limits.maxOpsPerSecond,
          );
          lastRefill = now;
          if (tokens < msg.ops.length) {
            return sendError(conn, "rate_limited", "slow down: op rate limit exceeded");
          }
          tokens -= msg.ops.length;
          /* ⚠ Nothing may be awaited between this check and the apply — see `writeGateNow`. */
          const frozen = opts.writeGateNow?.(roomId, "op");
          if (frozen) return sendError(conn, frozen.code, frozen.message);
          if (room.applyOps(conn.id, msg.ops).length > 0) opts.onActivity?.(roomId, conn.id, "op", joinContext);
          return;
        }
        case "sheetColumns": {
          /**
           * A5's derived-column list, declared by the CLIENT — decided 2026-07-30,
           * and `SheetColumnsMsgSchema` carries the full reasoning.
           *
           * ⚠ **Accepted only from a connection whose grant can WRITE**, and the
           * grant is the one the HOST issued at join. A viewer's declaration is
           * ignored, so the worst a read-only connection can do is talk.
           *
           * ⚠ **Ignored SILENTLY rather than refused.** A refusal would tell a
           * reader something about a sheet they may not be able to write at all,
           * and there is nothing for them to act on — this frame is housekeeping a
           * correct client sends on join, not an edit anybody made.
           */
          /* Silently, like the grant check below — housekeeping, not an edit. */
          if (await opts.writeGate?.(roomId, "sheetColumns", joinContext)) return;
          const room = await manager.get(roomId!);
          if (roleCanWrite(room.sheetGrantOf(conn.id).role)) {
            room.setDerivedColumns(msg.sheetId, msg.derivedColumnIds);
          }
          return;
        }
        case "sheetHistoryReq": {
          const grant = room.sheetGrantOf(conn.id);
          const memVisible = room.sheetHistoryFor(grant, msg.sheetId);
          let allVisible: HistoryEntry[];
          if (historyStore) {
            const { entries: persisted } = await historyStore.historyFor(roomId!, {
              sheetId: msg.sheetId,
              limit: 10_000,
            });
            const persistedVisible = narrowHistory(persisted, grant);
            const byId = new Map<string, HistoryEntry>();
            for (const e of persistedVisible) byId.set(e.id, e);
            for (const e of memVisible) byId.set(e.id, e);
            allVisible = [...byId.values()];
          } else {
            allVisible = [...memVisible];
          }
          allVisible.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
          const filteredBefore =
            msg.before !== undefined ? allVisible.filter((e) => e.at < msg.before!) : allVisible;
          const limit = Math.min(msg.limit ?? HISTORY_PAGE, HISTORY_PAGE);
          conn.send({
            t: "sheetHistory",
            sheetId: msg.sheetId,
            entries: filteredBefore.slice(0, limit),
            total: allVisible.length,
            hasMore: filteredBefore.length > limit,
          });
          return;
        }
        case "sheetOp": {
          // ⚠ **No `canWriteOps` check here, deliberately, and it is not an
          // omission.** That flag is the editor's coarse read-only downgrade from a
          // room ROLE. The sheet surface answers the same question per row and per
          // column inside `applySheetOps` (`mayWrite` starts with `roleCanWrite`), so
          // a second coarse gate in front of it would refuse with a reason the fine
          // one never chose — and a viewer would get "your role is read-only" where
          // the honest answer is which cells they may not write.
          const gatedSheet = await opts.writeGate?.(roomId, "sheetOp", joinContext);
          if (gatedSheet) return sendError(conn, gatedSheet.code, gatedSheet.message);
          if (msg.ops.length > limits.maxOpsPerBatch) {
            return sendError(conn, "bad_message", `batch too large (max ${limits.maxOpsPerBatch})`);
          }
          // The same token bucket as `op`. ⚠ Shared rather than a second bucket: the
          // limit protects the process, and two buckets would let one client spend
          // twice the budget by alternating frame types.
          const now = Date.now();
          tokens = Math.min(
            limits.maxOpsPerSecond,
            tokens + ((now - lastRefill) / 1000) * limits.maxOpsPerSecond,
          );
          lastRefill = now;
          if (tokens < msg.ops.length) {
            return sendError(conn, "rate_limited", "slow down: op rate limit exceeded");
          }
          tokens -= msg.ops.length;
          // ⚠ The grant comes from the ROOM — what the host issued at join — never
          // from the message. An ungranted sender resolves to `DENY_ALL` and is
          // refused every op, which is the failure this surface is built to prefer.
          // ⚠ And the identity from the AUTHORIZER, likewise never from the message — the sharer of a
          // shared scenario is checked against it (`not-sharer`); undefined when nobody vouched.
          const { refused } = room.applySheetOps(conn.id, msg.ops, room.sheetGrantOf(conn.id), verifiedIdentity);
          // ⚠ Back to the author only, never broadcast: "somebody was refused a
          // cell" is information about a row the other members may not be allowed to
          // know exists.
          if (refused.length > 0) {
            conn.send({
              t: "sheetRefused",
              refused: refused.map((r) => ({ op: r.op, reason: r.reason.ok ? "ok" : r.reason.reason })),
            });
          }
          return;
        }
        case "commentOp": {
          // ⚠ Same shape as `sheetOp` above, and the same reasoning for each part:
          // no coarse `canWriteOps` gate (the fine one inside `applyCommentOps`
          // answers per row), the SHARED token bucket so alternating frame types
          // cannot buy twice the budget, and the grant taken from the ROOM rather
          // than from the message.
          const gatedComment = await opts.writeGate?.(roomId, "commentOp", joinContext);
          if (gatedComment) return sendError(conn, gatedComment.code, gatedComment.message);
          if (msg.ops.length > limits.maxOpsPerBatch) {
            return sendError(conn, "bad_message", `batch too large (max ${limits.maxOpsPerBatch})`);
          }
          const nowC = Date.now();
          tokens = Math.min(
            limits.maxOpsPerSecond,
            tokens + ((nowC - lastRefill) / 1000) * limits.maxOpsPerSecond,
          );
          lastRefill = nowC;
          if (tokens < msg.ops.length) {
            return sendError(conn, "rate_limited", "slow down: op rate limit exceeded");
          }
          tokens -= msg.ops.length;
          const { accepted: acceptedComments, refused: refusedComments } = room.applyCommentOps(
            conn.id,
            msg.ops,
            room.sheetGrantOf(conn.id),
          );
          if (acceptedComments.length > 0) {
            emitDomainEvent({
              kind: "comment.ops",
              roomId,
              at: nowC,
              actor: verifiedIdentity ?? identity ?? conn.id,
              ops: acceptedComments,
            });
          }
          // ⚠ Back to the author only — a refusal names a row the others may not
          // be allowed to know exists.
          if (refusedComments.length > 0) {
            conn.send({ t: "commentRefused", refused: refusedComments });
          }
          return;
        }
        /**
         * Draft's deltas — `amalgative_draft` spec.md §18.5, plan.md 7.2c.
         *
         * ⚠ **`canWriteOps` IS the right gate here, unlike `sheetOp`.** The sheet
         * surface skips it because it answers the same question more precisely per
         * row and per column; Draft has no finer question to ask — a viewer may not
         * write geometry, full stop — so the coarse role gate is the honest one and
         * its message is accurate.
         *
         * ⚠ **A refusal is `draftRefused`, never `error`.** §18.4 requires that
         * divergence reaches the drafter as a MERGE, so an error frame in this path
         * would train a client to show a dialog where it should be showing two walls.
         * A refusal here means the request was never allowed — a read-only role, or a
         * branch that does not exist — which is a different event entirely.
         */
        case "draftPush": {
          if (!canWriteOps) return conn.send({ t: "draftRefused", reason: "role", branch: msg.branch });
          /* ⚠ `draftRefused`, never `error` — this path's rule (see above). The reason is the gate's code. */
          const gatedPush = await opts.writeGate?.(roomId, "draftPush", joinContext);
          if (gatedPush) return conn.send({ t: "draftRefused", reason: gatedPush.code, branch: msg.branch });
          if (msg.deltas.length > limits.maxOpsPerBatch) {
            return sendError(conn, "bad_message", `batch too large (max ${limits.maxOpsPerBatch})`);
          }
          // The same shared token bucket as `op` and `sheetOp` — one budget per
          // connection, so alternating frame types cannot buy extra throughput.
          const now = Date.now();
          tokens = Math.min(
            limits.maxOpsPerSecond,
            tokens + ((now - lastRefill) / 1000) * limits.maxOpsPerSecond,
          );
          lastRefill = now;
          if (tokens < msg.deltas.length) {
            return sendError(conn, "rate_limited", "slow down: op rate limit exceeded");
          }
          tokens -= msg.deltas.length;
          const res = room.applyDraftPush(conn.id, msg.branch, msg.deltas);
          if (typeof res === "string") {
            return conn.send({ t: "draftRefused", reason: res, branch: msg.branch });
          }
          // ⚠ The pusher gets its deltas back with their `seq`, which the fan-out to
          // peers deliberately skips it for. Without this the client that made the
          // edit is the only one that does not know where its own work landed.
          const head = room.draftHead(msg.branch);
          conn.send({
            t: "draftLog",
            branch: msg.branch,
            entries: res,
            head,
          });
          emitDomainEvent({
            kind: "draft.push",
            roomId,
            at: now,
            actor: verifiedIdentity ?? identity ?? conn.id,
            branch: msg.branch,
            count: res.length,
            head,
          });
          return;
        }
        case "draftPull": {
          const entries = room.draftSince(msg.branch, msg.since, msg.limit);
          if (entries === null) {
            return conn.send({ t: "draftRefused", reason: "unknown-branch", branch: msg.branch });
          }
          conn.send({
            t: "draftLog",
            branch: msg.branch,
            entries,
            head: room.draftHead(msg.branch),
          });
          return;
        }
        case "draftBranch": {
          if (!canWriteOps) return conn.send({ t: "draftRefused", reason: "role", branch: msg.name });
          const gatedBranch = await opts.writeGate?.(roomId, "draftBranch", joinContext);
          if (gatedBranch) return conn.send({ t: "draftRefused", reason: gatedBranch.code, branch: msg.name });
          const res = room.createDraftBranch(msg.name, msg.from, msg.forkSeq, identity ?? conn.id);
          if (typeof res === "string") {
            return conn.send({ t: "draftRefused", reason: res, branch: msg.name });
          }
          emitDomainEvent({
            kind: "draft.branch",
            roomId,
            at: Date.now(),
            actor: verifiedIdentity ?? identity ?? conn.id,
            branch: msg.name,
            from: msg.from,
            forkSeq: msg.forkSeq,
          });
          return;
        }
        case "draftIdReq": {
          // ⚠ Read-only roles are refused a tag rather than given one they cannot
          // mint under — a viewer holding a tag is a tag ordinal spent on nobody.
          if (!canWriteOps) return conn.send({ t: "draftRefused", reason: "role" });
          const gatedIds = await opts.writeGate?.(roomId, "draftIdReq", joinContext);
          if (gatedIds) return conn.send({ t: "draftRefused", reason: gatedIds.code });
          // ⚠ Only ever to the asker. A broadcast identity is two clients with one.
          // ⚠ Keyed on `identity` when the client sent one, so a drafter who rejoins
          // keeps the tag their existing ids were minted under; `conn.id` otherwise,
          // which is per-connection and the honest fallback for an anonymous joiner.
          return conn.send({
            t: "draftIds",
            ...room.grantDraftIdentity(identity ?? conn.id),
          });
        }
        case "chatSend": {
          const gatedChat = await opts.writeGate?.(roomId, "chatSend", joinContext);
          if (gatedChat) return sendError(conn, gatedChat.code, gatedChat.message);
          const nowChat = Date.now();
          tokens = Math.min(
            limits.maxOpsPerSecond,
            tokens + ((nowChat - lastRefill) / 1000) * limits.maxOpsPerSecond,
          );
          lastRefill = nowChat;
          if (tokens < 1) {
            return sendError(conn, "rate_limited", "slow down: op rate limit exceeded");
          }
          tokens -= 1;
          const frozenChat = opts.writeGateNow?.(roomId, "chatSend");
          if (frozenChat) return sendError(conn, frozenChat.code, frozenChat.message);
          const sender = verifiedIdentity ?? identity ?? lastPresence?.name ?? conn.id;
          const senderName = lastPresence?.name ?? verifiedIdentity ?? identity ?? "Anonymous";
          const message: ChatMessage = {
            id: msg.id,
            room: roomId,
            sender,
            senderName,
            body: msg.body,
            at: nowChat,
            ...(msg.replyTo !== undefined ? { replyTo: msg.replyTo } : {}),
            ...(msg.docId !== undefined ? { docId: msg.docId } : {}),
            ...(msg.page !== undefined ? { page: msg.page } : {}),
          };
          if (chatStore) {
            try {
              await chatStore.appendChatMessage(message);
            } catch {
              return sendError(conn, "internal", "failed to save chat message");
            }
          }
          room.broadcast({ t: "chatMessage", message });
          emitDomainEvent({
            kind: "chat.message",
            roomId,
            at: nowChat,
            actor: sender,
            message,
          });
          return;
        }
        case "chatHistoryReq": {
          const limit = Math.min(msg.limit ?? 100, 200);
          if (!chatStore) {
            return conn.send({ t: "chatHistory", messages: [], hasMore: false });
          }
          const page = await chatStore.listChatMessages(roomId, { before: msg.before, limit });
          return conn.send({ t: "chatHistory", messages: page.messages, hasMore: page.hasMore });
        }
        case "presence":
          lastPresence = msg.presence;
          room.setPresence(conn.id, msg.presence);
          room.broadcastPresence();
          opts.onActivity?.(roomId, conn.id, "presence", joinContext);
          return;
        case "ping":
          conn.send({ t: "pong" });
          return;
      }
    };

    ws.on("close", async () => {
      alive.delete(ws);
      onClose?.();
      onLeave?.();
      if (joined && roomId) {
        try {
          const room = await manager.get(roomId);
          room.leave(conn.id);
          room.broadcastPresence();
        } catch {
          /* server shutting down / storage already closed */
        }
      }
    });

    ws.on("error", () => {
      /* handled by close */
    });
  });

  const hb = opts.heartbeatMs ?? 30_000;
  if (hb > 0) {
    const timer = setInterval(() => {
      for (const ws of wss.clients) {
        if (alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        alive.set(ws, false);
        try {
          ws.ping();
        } catch {
          /* terminating */
        }
      }
    }, hb);
    timer.unref?.();
    wss.on("close", () => clearInterval(timer));
  }

  return wss;
}
