/**
 * `RoomManager` — and this file did not exist, which is most of why the bug below
 * shipped.
 *
 * ⚠ **The bug: a sheet room that went idle lost every row and every cell.** Two
 * faults compounding, and 116 tests were green over both:
 *
 * 1. `applySheetOps` fired no hook, so the manager never marked the room dirty —
 *    and `scheduleEvict` only saves a dirty room. The markup path had had that
 *    line since it was written.
 * 2. Both save sites called `room.snapshot()`, which is the socket-safe
 *    **markup-only** one. Sheet state lives on `persistedSnapshot()`, whose whole
 *    reason for existing is storage — and which carried a loud ⚠ about never
 *    reaching a client while the direction it was FOR went unwired.
 *
 * ⚠ **Why `Room`'s own tests could not catch it.** There is a test asserting
 * `persistedSnapshot()` carries the sheet and that a fresh room hydrates from it,
 * and it passes. It tests the method. Nothing tested who CALLS it. A unit test of a
 * correct component says nothing about whether anything reaches for it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "../src/roomManager.ts";
import { ALL, makeGrant, type Grant, type RoomSnapshot, type SheetOp } from "@amalgative/protocol";

const SHEET = "sh1";

/** A store that records what it was handed, so the SAVED bytes can be asserted. */
function memoryStore() {
  const saved = new Map<string, RoomSnapshot>();
  return {
    saved,
    loadSnapshot: async (id: string) => saved.get(id) ?? null,
    saveSnapshot: async (id: string, s: RoomSnapshot) => void saved.set(id, s),
  };
}

const OWNER: Grant = makeGrant({
  role: "owner",
  rows: ALL,
  columns: ALL,
  editableColumns: ["c1"],
});

const programme: SheetOp[] = [
  { kind: "row", sheetId: SHEET, rowId: "r1", parentId: null, order: "m", ts: 1, author: "A" },
  { kind: "cell", sheetId: SHEET, rowId: "r1", columnId: "c1", value: "Excavate", ts: 2, author: "A" },
];

const conn = (id: string) => ({ id, send: () => {}, close: () => {} });

function manager(store: ReturnType<typeof memoryStore>, idleEvictMs = 60_000) {
  return new RoomManager(store, { ...DEFAULT_MANAGER_CONFIG, idleEvictMs, sweepIntervalMs: 0 });
}

// ---------------------------------------------------------------------------
// The control — the editor's path must be untouched
// ---------------------------------------------------------------------------

test("a DOC room still round-trips through the manager, unchanged", async () => {
  // The control for everything below. `persistedSnapshot()` returns `snapshot()`
  // verbatim when a room holds no sheets, which is what makes the fix safe for the
  // editor's shipping persistence — asserted rather than asserted-about.
  const store = memoryStore();
  const m = manager(store);
  const room = await m.get("doc:p1/d1");
  room.applyOps("A", [
    {
      kind: "layers",
      docId: "d1",
      layers: [{ id: "l1", name: "Markup", visible: true, locked: false, printable: true }],
      ts: 1,
      author: "A",
    },
  ]);
  await m.persist("doc:p1/d1");
  const snap = store.saved.get("doc:p1/d1")!;
  assert.ok(snap.layers["d1"], "the doc room lost its layers");
  assert.equal(snap.sheet, undefined, "a doc room must not grow a sheet key");
});

// ---------------------------------------------------------------------------
// The bug
// ---------------------------------------------------------------------------

test("⚠ a sheet room's rows and cells reach STORAGE, not just the room", async () => {
  // Before the fix this saved a markup-only snapshot: `snap.sheet` was undefined
  // and the programme was gone.
  const store = memoryStore();
  const m = manager(store);
  const room = await m.get("project:p1");
  room.setDerivedColumns(SHEET, []);
  room.applySheetOps("A", programme, OWNER);
  await m.persist("project:p1");

  const snap = store.saved.get("project:p1")!;
  assert.ok(snap.sheet, "the sheet was not persisted — every row and cell is gone");
  assert.equal(snap.sheet[SHEET]?.rows.length, 1);
  assert.equal(snap.sheet[SHEET]?.cells[0]?.value, "Excavate");
});

test("⚠ a sheet op marks the room DIRTY, so eviction saves it", async () => {
  // The second fault, and the one that actually loses data in production: eviction
  // is the ordinary way a room is saved. `persist()` is only reached on shutdown or
  // by an admin, so fixing the snapshot method alone would have left the common
  // path silently dropping the programme.
  const store = memoryStore();
  const m = manager(store, 1);
  const room = await m.get("project:p1");
  const c = conn("A");
  room.join(c, { name: "n", color: "#fff" });
  room.setDerivedColumns(SHEET, []);
  room.applySheetOps("A", programme, OWNER);

  room.leave("A"); // last member out → onEmpty → scheduleEvict
  await new Promise((r) => setTimeout(r, 30));

  const snap = store.saved.get("project:p1");
  assert.ok(snap, "eviction saved nothing at all — the room was never dirty");
  assert.equal(snap.sheet?.[SHEET]?.rows.length, 1, "…and it saved the sheet");
  assert.equal(m.has("project:p1"), false, "the room really was evicted");
});

test("⚠ the evicted room comes BACK with its programme", async () => {
  // The whole point, end to end: eviction is not a data-loss event.
  const store = memoryStore();
  const m = manager(store, 1);
  const room = await m.get("project:p1");
  room.join(conn("A"), { name: "n", color: "#fff" });
  room.setDerivedColumns(SHEET, ["derived_col"]);
  room.applySheetOps("A", programme, OWNER);
  room.leave("A");
  await new Promise((r) => setTimeout(r, 30));

  const reloaded = await m.get("project:p1");
  const state = reloaded.sheetSnapshot(OWNER)[SHEET];
  assert.ok(state, "the reloaded room holds no sheet");
  assert.equal(state.rows.length, 1);
  assert.equal(state.cells[0]?.value, "Excavate");
  // ⚠ And A5's declaration came back with it, or the reloaded room would refuse
  // every cell op with `columns-undeclared` until the host thought to re-declare.
  assert.deepEqual([...(reloaded.derivedColumnsOf(SHEET) ?? [])], ["derived_col"]);
});

test("⚠ a room with NO ops is not saved, so eviction cannot blank a stored one", async () => {
  // The dirty flag has a second job: a room that was loaded, read and never written
  // must not overwrite what is in storage. Marking every room dirty on `get` would
  // make an empty rehydration a destructive write.
  const store = memoryStore();
  const m = manager(store, 1);
  const seeded = await m.get("project:p1");
  seeded.setDerivedColumns(SHEET, []);
  seeded.applySheetOps("A", programme, OWNER);
  await m.persist("project:p1");
  const before = store.saved.get("project:p1")!;

  // A second manager loads it, touches nothing, and drains.
  const m2 = manager(store, 1);
  const room2 = await m2.get("project:p1");
  room2.join(conn("B"), { name: "n", color: "#fff" });
  room2.leave("B");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.saved.get("project:p1"), before, "an untouched room rewrote storage");
});

test("the manager's admin view reports members without needing a grant", async () => {
  // `describe()` uses the UNFILTERED roster deliberately: it is the operator's view
  // of the process, not a member's view of the room. Asserted so a later change to
  // `rosterFor` does not quietly narrow the console instead.
  const store = memoryStore();
  const m = manager(store);
  const room = await m.get("project:p1");
  room.join(conn("A"), { name: "Sam", color: "#f00" });
  room.setSheetGrant("A", makeGrant({ role: "viewer", rows: ALL, columns: ALL }));
  const d = m.describe();
  assert.equal(d[0]?.members, 1);
  assert.equal(d[0]?.roster[0]?.presence.name, "Sam");
});

test("⚠⚠ §13.4's history is persisted AS IT HAPPENS, not at snapshot time", async () => {
  // A room holds only a capped window in memory, and the snapshot is written on
  // eviction. History that waited for that would be lost with the room if the
  // process stopped first, and would already have been trimmed by the cap.
  const appended: { roomId: string; ids: string[] }[] = [];
  const store = {
    loadSnapshot: async () => null,
    saveSnapshot: async () => {},
    appendHistory: async (roomId: string, entries: readonly { id: string }[]) => {
      appended.push({ roomId, ids: entries.map((e) => e.id) });
    },
  };
  const mgr = new RoomManager(store as never, { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 });
  const room = await mgr.get("project:p1");
  room.setDerivedColumns("sht_1", []);
  room.applySheetOps("A", programme, OWNER);

  assert.ok(appended.length > 0, "nothing was persisted at the moment of the write");
  assert.equal(appended[0]!.roomId, "project:p1");
  await mgr.shutdown();
});

test("⚠ a store WITHOUT appendHistory still works — it simply keeps none", async () => {
  // The method is optional so a store predating §13.4 keeps working. A required one
  // would make an older deployment fail to start rather than merely lack a feature.
  const store = { loadSnapshot: async () => null, saveSnapshot: async () => {} };
  const mgr = new RoomManager(store as never, { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 });
  const room = await mgr.get("project:p1");
  room.setDerivedColumns("sht_1", []);
  assert.doesNotThrow(() => room.applySheetOps("A", programme, OWNER));
  await mgr.shutdown();
});

test("⚠⚠ a FAILING history write does not wedge the op handler", async () => {
  // ⚠ `ws-host` HANGS on a rejected promise inside a message handler: nothing is
  // sent and the client waits forever. Losing a history entry is bad; wedging the
  // connection that produced it is worse.
  const store = {
    loadSnapshot: async () => null,
    saveSnapshot: async () => {},
    appendHistory: async () => {
      throw new Error("disk on fire");
    },
  };
  const mgr = new RoomManager(store as never, { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 });
  const room = await mgr.get("project:p1");
  room.setDerivedColumns("sht_1", []);
  const out = room.applySheetOps("A", programme, OWNER);
  assert.ok(out.accepted.length > 0, "the write itself was lost to a history failure");
  // Give the rejected promise a turn to surface as an unhandled rejection if it can.
  await new Promise((r) => setTimeout(r, 10));
  await mgr.shutdown();
});
