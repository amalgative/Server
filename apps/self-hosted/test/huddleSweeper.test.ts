/**
 * The retention sweeper — `docs/HUDDLE.md` §A8, §A11 step 8 — against BOTH store
 * backends, with the real join service and a real `RoomManager`, and no server.
 *
 * ⚠⚠ The ways a sweep goes wrong quietly, each a case here:
 * - the boundary is off by one (a Huddle kept a day longer is harmless; one purged a
 *   millisecond EARLY breaks a promise);
 * - an OPEN or FINISHING Huddle with a stray `purgeAt` is swept while people work in it;
 * - a Huddle REOPENED after the sweep listed it is purged from the stale listing;
 * - the tombstone answers a correct code with `bad-code` instead of `410 purged`;
 * - a stale ticket re-opens a purged room;
 * - ⚠⚠ a purged room still LIVE in the `RoomManager` is written straight back to disk by
 *   the next shutdown — the purge reports success and the data returns on its own;
 * - one Huddle whose purge throws keeps every other Huddle past its date.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoomSnapshot, ServerMsg } from "@amalgative/protocol";
import {
  MemoryStore,
  SqliteStore,
  huddleControlRoom,
  huddleDocumentRoom,
  pdfBlobKey,
  RETENTION_ACTOR,
  type HuddleCapableStore,
  type HuddleRecord,
} from "@amalgative/storage";
import { RoomManager, DEFAULT_MANAGER_CONFIG } from "@amalgative/sync-core";
import { createHuddleService } from "../src/huddles.ts";
import { PURGED_MESSAGE, startSweeper, sweepHuddles } from "../src/huddleSweeper.ts";

const T = 1_800_000_000_000;
const DAY = 86_400_000;
const SHARED = "a".repeat(64);
const PRIVATE = "b".repeat(64);
const snap = (room: string): RoomSnapshot => ({ room, markups: {}, layers: {}, pages: {}, clock: 1 });

function backends(): { name: string; make: () => { store: HuddleCapableStore; done: () => void } }[] {
  return [
    { name: "memory", make: () => ({ store: new MemoryStore(), done: () => {} }) },
    {
      name: "sqlite",
      make: () => {
        const dir = mkdtempSync(join(tmpdir(), "amed-sweep-"));
        const store = new SqliteStore(join(dir, "store.db"));
        return { store, done: () => { void store.close(); rmSync(dir, { recursive: true, force: true }); } };
      },
    },
  ];
}

/** A Huddle made through the real service, so its code, password and host key are real. */
async function makeHuddle(svc: ReturnType<typeof createHuddleService>, title: string, password?: string) {
  const r = await svc.create({ title, identity: "ann@x", mode: "open", ...(password ? { password } : {}) }, { admin: true });
  assert.equal(r.status, 201);
  return r.body as { huddleId: string; code: string; hostKey: string };
}

/** Put a Huddle in a state, with the date the host's finish would have set. */
async function setState(s: HuddleCapableStore, id: string, state: HuddleRecord["state"], purgeAt: number | undefined) {
  const h = (await s.getHuddle(id))!;
  const { purgeAt: _old, ...rest } = h;
  await s.updateHuddle({ ...rest, state, ...(purgeAt === undefined ? {} : { purgeAt }) });
}

async function world(s: HuddleCapableStore) {
  let clock = T;
  const svc = createHuddleService({ store: s, secret: "s".repeat(64), hostCode: "", now: () => clock });
  const done = await makeHuddle(svc, "Finished review", "hunter2");
  const live = await makeHuddle(svc, "Live review");
  for (const [h, docId, pdf] of [[done, "a-101", SHARED], [done, "a-102", PRIVATE], [live, "a-101", SHARED]] as const) {
    await s.putHuddleDocument({ huddleId: h.huddleId, docId, name: `${docId}.pdf`, pdfHash: pdf, bytes: 1, status: "open", position: 0, addedBy: "ann@x", addedAt: T });
    await s.saveSnapshot(huddleDocumentRoom(h.huddleId, docId), snap(huddleDocumentRoom(h.huddleId, docId)));
  }
  for (const h of [done, live]) await s.saveSnapshot(huddleControlRoom(h.huddleId), snap(huddleControlRoom(h.huddleId)));
  await s.saveSnapshot("project:seq-proj-1", snap("project:seq-proj-1"));
  await s.putBlob(pdfBlobKey(SHARED), new Uint8Array([1]));
  await s.putBlob(pdfBlobKey(PRIVATE), new Uint8Array([2]));
  const DUE = T + 30 * DAY;
  await setState(s, done.huddleId, "finished", DUE);
  return { svc, done, live, DUE, setNow: (t: number) => { clock = t; } };
}

for (const b of backends()) {
  test(`[${b.name}] ⚠⚠ the boundary: due at P, a sweep at P-1 keeps it and a sweep at P purges it`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      assert.deepEqual((await sweepHuddles(s, w.DUE - 1)).purged, [], "purged a millisecond EARLY");
      assert.equal((await s.getHuddle(w.done.huddleId))?.state, "finished");
      const r = await sweepHuddles(s, w.DUE);
      assert.deepEqual(r.purged, [w.done.huddleId], "purge_at === now is due (§A8: purge_at <= now)");
      assert.deepEqual(r.released, [pdfBlobKey(PRIVATE)]);
      assert.deepEqual(r.failed, []);
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠ never an OPEN or FINISHING Huddle, however old its date — and never a tombstone twice`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      await setState(s, w.live.huddleId, "open", T); // a stray date on a live Huddle
      const third = await makeHuddle(w.svc, "Being finished");
      await setState(s, third.huddleId, "finishing", T);
      const r = await sweepHuddles(s, w.DUE + 365 * DAY);
      assert.deepEqual(r.purged, [w.done.huddleId]);
      assert.equal((await s.getHuddle(w.live.huddleId))?.state, "open", "⚠⚠ swept an OPEN Huddle");
      assert.equal((await s.getHuddle(third.huddleId))?.state, "finishing", "⚠⚠ swept a FINISHING Huddle");
      assert.notEqual(await s.loadSnapshot(huddleDocumentRoom(w.live.huddleId, "a-101")), null);

      const events = await s.listHuddleEvents(w.done.huddleId);
      const tomb = await s.getHuddle(w.done.huddleId);
      assert.deepEqual((await sweepHuddles(s, w.DUE + 400 * DAY)).purged, [], "re-purged a tombstone");
      assert.deepEqual(await s.getHuddle(w.done.huddleId), tomb);
      assert.deepEqual(await s.listHuddleEvents(w.done.huddleId), events);
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠ a Huddle REOPENED after the sweep listed it is not purged from the stale listing`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      const stale = await s.listHuddles(); // the sweeper's listing, taken while it was due
      await setState(s, w.done.huddleId, "open", undefined); // the host reopens it
      const staleStore = new Proxy(s, {
        get: (t, k) => (k === "listHuddles" ? async () => stale : Reflect.get(t, k, t)),
      }) as HuddleCapableStore;
      const r = await sweepHuddles(staleStore, w.DUE);
      assert.deepEqual(r.purged, [], "⚠⚠ purged a Huddle its host had just reopened");
      assert.equal((await s.getHuddle(w.done.huddleId))?.state, "open");
      assert.equal((await s.listHuddleDocuments(w.done.huddleId)).length, 2);
      assert.notEqual(await s.getBlob(pdfBlobKey(PRIVATE)), null);
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠ drawings: one shared with a live Huddle survives, one only the purged Huddle used is released`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      await sweepHuddles(s, w.DUE);
      assert.notEqual(await s.getBlob(pdfBlobKey(SHARED)), null, "⚠⚠ released a drawing the live Huddle still uses");
      assert.equal(await s.getBlob(pdfBlobKey(PRIVATE)), null, "left an orphan nothing will ever reclaim");
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠⚠ the tombstone: 410 for the RIGHT code, bad-code for a wrong one, and no room re-opens`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      /* A ticket minted before the purge, still inside its ten minutes after it. */
      w.setNow(w.DUE - 60_000);
      const j = await w.svc.join({ code: w.done.code, password: "hunter2", identity: "bo@x" });
      assert.equal(j.status, 200);
      const ticket = (j.body as { ticket: string }).ticket;
      const liveJoin = await w.svc.join({ code: w.live.code, identity: "bo@x" });
      const liveTicket = (liveJoin.body as { ticket: string }).ticket;

      w.setNow(w.DUE);
      await sweepHuddles(s, w.DUE);

      const t = await s.getHuddle(w.done.huddleId);
      assert.equal(t?.state, "purged");
      assert.equal(t?.title, "Finished review", "the tombstone lost its title — a late link cannot say what was deleted");

      assert.deepEqual(await w.svc.join({ code: w.done.code, password: "hunter2", identity: "bo@x" }), { status: 410, body: { reason: "purged" } });
      assert.deepEqual(await w.svc.join({ code: w.done.code, identity: "bo@x" }), { status: 410, body: { reason: "purged" } },
        "a correct code without the password must still hear 410 — the dropped password hash must not change the answer");
      assert.deepEqual(await w.svc.join({ code: w.done.code, identity: "ann@x", hostKey: w.done.hostKey }), { status: 410, body: { reason: "purged" } });
      assert.deepEqual(await w.svc.join({ code: "ZZZZ-ZZZZ-ZZZZ", identity: "bo@x" }), { status: 401, body: { reason: "bad-code" } },
        "a WRONG code must not learn that anything was purged");

      for (const room of [huddleDocumentRoom(w.done.huddleId, "a-101"), huddleControlRoom(w.done.huddleId)]) {
        const v = await w.svc.admitToRoom(ticket, room);
        assert.equal(v?.ok, false, `⚠⚠ a stale ticket re-opened ${room} after the purge`);
      }
      assert.equal((await w.svc.admitToRoom(liveTicket, huddleDocumentRoom(w.live.huddleId, "a-101")))?.ok, true,
        "the LIVE Huddle's ticket stopped working");
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠ another Huddle's rooms and a Sequence project's room are untouched`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      await sweepHuddles(s, w.DUE);
      for (const gone of [huddleControlRoom(w.done.huddleId), huddleDocumentRoom(w.done.huddleId, "a-101"), huddleDocumentRoom(w.done.huddleId, "a-102")]) {
        assert.equal(await s.loadSnapshot(gone), null, `${gone} survived`);
      }
      for (const kept of [huddleControlRoom(w.live.huddleId), huddleDocumentRoom(w.live.huddleId, "a-101"), "project:seq-proj-1"]) {
        assert.notEqual(await s.loadSnapshot(kept), null, `⚠⚠ ${kept} was deleted by another Huddle's purge`);
      }
    } finally { close(); }
  });

  test(`[${b.name}] ⚠⚠⚠ a purged room that was LIVE is discarded, not written back to disk at shutdown`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      const m = new RoomManager(s, { ...DEFAULT_MANAGER_CONFIG, sweepIntervalMs: 0 });
      const deadRoom = huddleDocumentRoom(w.done.huddleId, "a-101");
      const liveRoom = huddleDocumentRoom(w.live.huddleId, "a-101");
      const got: ServerMsg[] = [];
      let closed = false;
      const conn = { id: "c1", send: (msg: ServerMsg) => void got.push(msg), close: () => { closed = true; } };
      (await m.get(deadRoom)).join(conn, { name: "Bo", color: "#f00" });
      await m.get(liveRoom);

      const r = await sweepHuddles(s, w.DUE, { rooms: m });
      assert.deepEqual(r.purged, [w.done.huddleId]);
      assert.equal(m.has(deadRoom), false, "the purged room is still live in the manager");
      assert.equal(m.has(liveRoom), true, "⚠⚠ discarded ANOTHER Huddle's live room");
      assert.equal(closed, true, "the member of a purged room was left connected");
      assert.ok(got.some((f) => f.t === "error" && f.fatal && f.message === PURGED_MESSAGE), "the member was not told why");
      assert.ok(got.some((f) => f.t === "error" && f.code === "huddle_purged"), "⚠ a purge was reported as a permission refusal, not as huddle_purged");

      await m.shutdown(); // persists every live room
      assert.equal(await s.loadSnapshot(deadRoom), null, "⚠⚠⚠ shutdown wrote the purged room back — the purge undid itself");
      assert.notEqual(await s.loadSnapshot(liveRoom), null);
    } finally { close(); }
  });

  test(`[${b.name}] ⚠ one Huddle whose purge throws does not keep the others past their date`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      const other = await makeHuddle(w.svc, "Also finished");
      await setState(s, other.huddleId, "finished", w.DUE);
      const failing = new Proxy(s, {
        get: (t, k) => k === "purgeHuddle"
          ? async (id: string, o: never) => { if (id === w.done.huddleId) throw new Error("disk on fire"); return t.purgeHuddle(id, o); }
          : Reflect.get(t, k, t),
      }) as HuddleCapableStore;
      const r = await sweepHuddles(failing, w.DUE);
      assert.deepEqual(r.purged, [other.huddleId]);
      assert.deepEqual(r.failed, [{ huddleId: w.done.huddleId, error: "disk on fire" }]);
      /* And the next sweep, with the fault gone, finishes the job. */
      assert.deepEqual((await sweepHuddles(s, w.DUE + DAY)).purged, [w.done.huddleId]);
    } finally { close(); }
  });
}

test("startSweeper sweeps at start and on its interval, and stop() waits for the sweep in hand", async () => {
  const s = new MemoryStore();
  const w = await world(s);
  let sweeps = 0;
  const purged: string[] = [];
  const stop = startSweeper(s, {
    intervalMs: 5,
    now: () => w.DUE,
    log: () => {},
    onSweep: (r) => { sweeps++; purged.push(...r.purged); },
  });
  await new Promise((r) => setTimeout(r, 60));
  await stop();
  const after = sweeps;
  assert.ok(after >= 2, `expected a sweep at start and at least one on the interval, saw ${after}`);
  assert.deepEqual(purged, [w.done.huddleId], "purged once, never again");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sweeps, after, "the sweeper kept running after stop()");
});

test("⚠ stop() during a sweep lets it finish the Huddle in hand and start no other", async () => {
  const s = new MemoryStore();
  const w = await world(s);
  const other = await makeHuddle(w.svc, "Also finished");
  await setState(s, other.huddleId, "finished", w.DUE);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  const slow = new Proxy(s, {
    get: (t, k) => k === "purgeHuddle"
      ? async (id: string, o: never) => { calls++; await gate; return t.purgeHuddle(id, o); }
      : Reflect.get(t, k, t),
  }) as HuddleCapableStore;
  const stop = startSweeper(slow, { intervalMs: 60_000, now: () => w.DUE, log: () => {} });
  await new Promise((r) => setTimeout(r, 10)); // the first purge is now waiting on the gate
  let stopped = false;
  const stopping = stop().then(() => { stopped = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stopped, false, "stop() returned while a purge was still running — the store could be closed under it");
  release();
  await stopping;
  assert.equal(calls, 1, "a stopped sweeper started another purge");
});

/* ── the upload side of §A8's in-flight hazard ─────────────────────────────── */

const PDF_BYTES = Buffer.from("%PDF-1.4\n% shared drawing\n%%EOF\n", "latin1");
const PDF_HASH = createHash("sha256").update(PDF_BYTES).digest("hex");

for (const b of backends()) {
  test(`[${b.name}] ⚠⚠⚠ a purge landing right after an upload's store write never strands the new document`, async () => {
    const { store: raw, done: close } = b.make();
    try {
      let clock = T;
      /* A Huddle over the same drawing, finished and due — the one whose purge could release the blob. */
      const pre = createHuddleService({ store: raw, secret: "s".repeat(64), hostCode: "", now: () => clock });
      const old = await makeHuddle(pre, "Old review");
      await raw.putHuddleDocument({ huddleId: old.huddleId, docId: "a-101", name: "a.pdf", pdfHash: PDF_HASH, bytes: PDF_BYTES.length, status: "open", position: 0, addedBy: "ann@x", addedAt: T });
      await raw.putBlob(pdfBlobKey(PDF_HASH), PDF_BYTES);
      await setState(raw, old.huddleId, "finished", T);

      /* ⚠ The interleaving, made deterministic: after EVERY store write the upload makes,
         the sweeper runs. The old upload wrote the blob and then the row as two calls, and
         a purge between them counted no reference and released the blob under it. */
      const writes = new Set(["putBlob", "putHuddleDocument", "addHuddleDocument"]);
      const store = new Proxy(raw, {
        get(t, k, r) {
          const v = Reflect.get(t, k, r);
          if (typeof v !== "function") return v;
          if (!writes.has(String(k))) return v.bind(t);
          return async (...args: unknown[]) => {
            const out = await v.apply(t, args);
            await sweepHuddles(t, clock);
            return out;
          };
        },
      });
      const svc = createHuddleService({ store, secret: "s".repeat(64), hostCode: "", now: () => clock });
      const fresh = await makeHuddle(svc, "New review");
      const host = await svc.join({ code: fresh.code, identity: "ann@x", hostKey: fresh.hostKey });
      const ticket = (host.body as { ticket: string }).ticket;
      const put = await svc.putDocument({ huddleId: fresh.huddleId, docId: "a-101", name: "a.pdf", bytes: PDF_BYTES, sha256: PDF_HASH, authorization: `Bearer ${ticket}` });
      assert.equal(put.status, 201);
      assert.equal((await raw.getHuddle(old.huddleId))?.state, "purged", "the control — the purge really ran");
      const got = await svc.getDocument({ huddleId: fresh.huddleId, docId: "a-101", authorization: `Bearer ${ticket}` });
      assert.equal(got.status, 200, "⚠⚠⚠ the new document's PDF was released by another Huddle's purge — it 500s for everyone");
    } finally { close(); }
  });

  test(`[${b.name}] addHuddleDocument re-checks inside the write: a duplicate id, a finished Huddle and a tombstone write NOTHING`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const svc = createHuddleService({ store: s, secret: "s".repeat(64), hostCode: "" });
      const h = await makeHuddle(svc, "R");
      const doc = { huddleId: h.huddleId, docId: "a-101", name: "a.pdf", pdfHash: PRIVATE, bytes: 1, status: "open" as const, addedBy: "ann@x", addedAt: T };
      const first = await s.addHuddleDocument(doc, new Uint8Array([1]));
      assert.ok(first.ok && first.doc.position === 0);
      const second = await s.addHuddleDocument({ ...doc, docId: "a-102" }, new Uint8Array([1]));
      assert.ok(second.ok && second.doc.position === 1, "position is after every existing document");

      /* ⚠ The same id with a DIFFERENT drawing: refused, and neither the row nor a blob changes. */
      assert.deepEqual(await s.addHuddleDocument({ ...doc, pdfHash: SHARED, name: "other.pdf" }, new Uint8Array([9])), { ok: false, reason: "exists" });
      assert.equal((await s.listHuddleDocuments(h.huddleId)).find((d) => d.docId === "a-101")?.pdfHash, PRIVATE, "⚠⚠ a second upload overwrote the first");
      assert.equal(await s.getBlob(pdfBlobKey(SHARED)), null, "a refused add still wrote its blob");

      await setState(s, h.huddleId, "finished", T + DAY);
      assert.deepEqual(await s.addHuddleDocument({ ...doc, docId: "a-103" }, new Uint8Array([1])), { ok: false, reason: "not-open" });
      await s.purgeHuddle(h.huddleId, { at: T + DAY, by: RETENTION_ACTOR });
      assert.deepEqual(await s.addHuddleDocument({ ...doc, docId: "a-104", pdfHash: SHARED }, new Uint8Array([1])), { ok: false, reason: "gone" });
      assert.deepEqual(await s.listHuddleDocuments(h.huddleId), [], "⚠⚠ a document was written under a tombstone");
      assert.equal(await s.getBlob(pdfBlobKey(SHARED)), null);
      assert.deepEqual(await s.addHuddleDocument({ ...doc, huddleId: "h-aaaaaaaaaaaaaaaa" }, new Uint8Array([1])), { ok: false, reason: "gone" });
    } finally { close(); }
  });
}

for (const b of backends()) {
  test(`[${b.name}] patchHuddleDocument re-checks inside the write: a finished Huddle, a tombstone and a missing row change NOTHING`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const svc = createHuddleService({ store: s, secret: "s".repeat(64), hostCode: "" });
      const h = await makeHuddle(svc, "R");
      await s.addHuddleDocument({ huddleId: h.huddleId, docId: "a-101", name: "a.pdf", pdfHash: PRIVATE, bytes: 1, status: "open", addedBy: "ann@x", addedAt: T }, new Uint8Array([1]));
      const ok = await s.patchHuddleDocument(h.huddleId, "a-101", { status: "locked", name: "A-101 rev B.pdf" });
      assert.ok(ok.ok && ok.before.status === "open" && ok.doc.status === "locked" && ok.doc.name === "A-101 rev B.pdf");
      assert.equal((await s.listHuddleDocuments(h.huddleId))[0]?.status, "locked", "the patch was not stored");
      assert.deepEqual(await s.patchHuddleDocument(h.huddleId, "nope", { status: "open" }), { ok: false, reason: "missing" });
      assert.deepEqual(await s.listHuddleDocuments(h.huddleId).then((d) => d.map((x) => x.docId)), ["a-101"], "⚠ a patch to a missing id CREATED a row");

      await setState(s, h.huddleId, "finishing", undefined);
      assert.deepEqual(await s.patchHuddleDocument(h.huddleId, "a-101", { status: "open" }), { ok: false, reason: "not-open" });
      assert.equal((await s.listHuddleDocuments(h.huddleId))[0]?.status, "locked", "⚠⚠ a document changed inside a finishing Huddle");

      await setState(s, h.huddleId, "finished", T);
      await s.purgeHuddle(h.huddleId, { at: T, by: RETENTION_ACTOR });
      assert.deepEqual(await s.patchHuddleDocument(h.huddleId, "a-101", { status: "open" }), { ok: false, reason: "gone" });
      assert.deepEqual(await s.listHuddleDocuments(h.huddleId), [], "⚠⚠⚠ a patch re-created a document under a tombstone");
    } finally { close(); }
  });
}

for (const b of backends()) {
  test(`[${b.name}] ⚠⚠ a purge removes verification state and device tokens — they name addresses`, async () => {
    const { store: s, done: close } = b.make();
    try {
      const w = await world(s);
      for (const id of [w.done.huddleId, w.live.huddleId]) {
        await s.putVerification({ huddleId: id, email: "bo@x.example", challenge: { codeHash: "h", sentAt: T, expiresAt: T + 1, attemptsLeft: 5 }, sends: [T] });
        await s.putDeviceToken({ tokenHash: `tok-${id}`, huddleId: id, email: "bo@x.example", createdAt: T });
      }
      await sweepHuddles(s, w.DUE);
      assert.equal(await s.getVerification(w.done.huddleId, "bo@x.example"), null, "⚠⚠ a purged Huddle's verification row survived");
      assert.equal(await s.findDeviceToken(`tok-${w.done.huddleId}`), null, "⚠⚠ a purged Huddle's device token survived");
      assert.notEqual(await s.getVerification(w.live.huddleId, "bo@x.example"), null, "⚠ the purge took ANOTHER Huddle's verification");
      assert.notEqual(await s.findDeviceToken(`tok-${w.live.huddleId}`), null);
    } finally { close(); }
  });
}

test("[sqlite] ⚠ a database from an earlier build gains require_verification on open, and the flag round-trips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-migrate-"));
  const file = join(dir, "store.db");
  try {
    /* The `huddles` table as an earlier build of this branch created it — no column. */
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE huddles (id TEXT PRIMARY KEY, title TEXT NOT NULL, host TEXT NOT NULL, host_key_hash TEXT NOT NULL,
      mode TEXT NOT NULL, open_role TEXT NOT NULL, code_hash TEXT NOT NULL, code_lookup TEXT NOT NULL UNIQUE, password_hash TEXT,
      state TEXT NOT NULL, round INTEGER NOT NULL, retention_days INTEGER, purge_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    old.close();
    const s = new SqliteStore(file);
    try {
      const rec: HuddleRecord = { id: "h-abcdefghijklmnop", title: "T", host: "ann@x", hostKeyHash: "k", mode: "invite", openRole: "markup", codeHash: "c", codeLookup: "l", state: "open", round: 1, retentionDays: 30, requireVerification: true, createdAt: T, updatedAt: T };
      await s.createHuddle(rec);
      assert.equal((await s.getHuddle(rec.id))?.requireVerification, true);
      const { requireVerification: _off, ...off } = rec;
      await s.updateHuddle(off);
      assert.equal((await s.getHuddle(rec.id))?.requireVerification, undefined, "turning it off did not stick");
    } finally { await s.close(); }
    /* Opening again must not try to add the column twice. */
    await new SqliteStore(file).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
