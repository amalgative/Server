/**
 * ⚠⚠⚠ §A11 step 6's gate, made DETERMINISTIC: "an op in flight across finish is refused".
 *
 * Over real sockets the window is a few microtasks wide and a test only hits it by luck.
 * Here the op's async gate is held — its store read has come back "open" but has not yet
 * returned — while the host finishes the Huddle; then it is released. That is exactly the
 * op that passed the async gate before the freeze. The op path below is ws-host's, step
 * for step (`writeGate`, then `writeGateNow`, then apply, nothing awaited between the last
 * two — `writeGateCoverage.test.ts` holds host.ts to that).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, huddleDocumentRoom } from "@amalgative/storage";
import type { RoomSnapshot } from "@amalgative/protocol";
import { createHuddleService, roundSnapshotKey } from "../src/huddles.ts";

test("⚠⚠⚠ an op that passed the async gate BEFORE the freeze is refused, and the archive equals the room", { timeout: 10_000 }, async () => {
  const store = new MemoryStore();
  /* A live room the finish can read, holding what ops were applied. */
  const applied: string[] = [];
  const live = (room: string): RoomSnapshot => ({ room, markups: { "a-101": applied.map((id) => ({ id }) as never) }, layers: {}, pages: {}, clock: applied.length });
  const svc = createHuddleService({
    store, secret: "s".repeat(64), hostCode: "",
    rooms: { liveSnapshot: (room) => live(room), discardWhere: () => [], kick: () => false },
  });
  const created = (await svc.create({ title: "T", identity: "ann@x", mode: "open" }, { admin: true })).body as { huddleId: string; code: string; hostKey: string };
  const id = created.huddleId;
  const hostTicket = ((await svc.join({ code: created.code, identity: "ann@x", hostKey: created.hostKey })).body as { ticket: string }).ticket;
  await store.addHuddleDocument({ huddleId: id, docId: "a-101", name: "a.pdf", pdfHash: "a".repeat(64), bytes: 1, status: "open", addedBy: "ann@x", addedAt: 1 }, new Uint8Array([1]));
  const room = huddleDocumentRoom(id, "a-101");

  /** ws-host's op path, in order. */
  async function hostOp(markupId: string) {
    const gated = await svc.writeGate(room, "op");
    if (gated) return gated;
    const frozen = svc.writeGateNow(room, "op");
    if (frozen) return frozen;
    applied.push(markupId);
    return null;
  }

  /* The control: an op with nothing in the way applies. */
  assert.equal(await hostOp("m-1"), null);

  /* Hold the NEXT store read of the Huddle — the gate's — after it has read "open". */
  const realGet = store.getHuddle.bind(store);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let armed = true;
  store.getHuddle = async (hid: string) => {
    const rec = await realGet(hid);
    if (armed) { armed = false; await held; }
    return rec;
  };
  const inFlight = hostOp("m-late");
  await new Promise((r) => setImmediate(r)); // the gate is now waiting, holding "open"

  const fin = await svc.finish({ huddleId: id, authorization: `Bearer ${hostTicket}` });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  release();
  const verdict = await inFlight;
  assert.equal(verdict?.code, "huddle_finished", `⚠⚠⚠ an op in flight across finish was APPLIED after the freeze (verdict ${JSON.stringify(verdict)})`);

  const archived = JSON.parse(Buffer.from((await store.getBlob(roundSnapshotKey(id, 1, "a-101")))!).toString()) as RoomSnapshot;
  assert.deepEqual(archived.markups, live(room).markups, "⚠⚠⚠ the room and its round archive disagree");
  assert.deepEqual(applied, ["m-1"]);
});
