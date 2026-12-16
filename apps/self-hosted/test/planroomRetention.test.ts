/**
 * Plan Room retention — `docs/PLANROOM.md` §6, §9 step 7, `spec.md` §64.14 — through the
 * service with a clock the test holds (retention is days; a real server cannot wait them).
 *
 * The gate: **the current version, a shared version and a reviewed or marked-up version
 * survive; a removed version says it was removed, and when, instead of vanishing; a blob
 * another file still names survives; and the default keeps everything.**
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MemoryPublishedLinkStore, MemoryStore, SqliteStore } from "@amalgative/storage";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPlanroomService } from "../src/planrooms.ts";
import { post, withServer, planroom, bearer } from "./planroomHelpers.ts";

const DAY = 86_400_000;
const pdfOf = (tag: string) => new Uint8Array(Buffer.from(`%PDF-1.4 ${tag}`));
const hashOf = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function fixture(store: MemoryStore | SqliteStore) {
  let t = Date.UTC(2026, 0, 1);
  const links = new MemoryPublishedLinkStore();
  const svc = createPlanroomService({ store, secret: "k".repeat(64), hostCode: "", dataDir: "/nonexistent", now: () => t, links: { store: links, workspaceId: "w" } });
  const c = (await svc.create({ title: "T", identity: "ann@x", mode: "open", retentionDays: 30 }, { admin: true })).body as { planroomId: string; code: string; hostKey: string };
  const host = async () => `Bearer ${((await svc.join({ code: c.code, identity: "ann@x", hostKey: c.hostKey })).body as { ticket: string }).ticket}`;
  const add = async (name: string, bytes: Uint8Array) =>
    ((await svc.addFile({ planroomId: c.planroomId, folder: "/", name, claimedSha256: hashOf(bytes), note: null, bytes, sha256: hashOf(bytes), authorization: await host() })).body as { fileId: string }).fileId;
  const revise = async (fileId: string, bytes: Uint8Array) => {
    const auth = await host();
    assert.equal((await svc.checkout({ planroomId: c.planroomId, fileId, authorization: auth, body: {} })).status, 200);
    const r = await svc.checkin({ planroomId: c.planroomId, fileId, claimedSha256: hashOf(bytes), note: null, bytes, sha256: hashOf(bytes), authorization: auth });
    assert.equal(r.status, 200);
  };
  const versions = async (fileId: string) =>
    ((await svc.versions({ planroomId: c.planroomId, fileId, authorization: await host() })).body as { versions: { version: number; removedAt?: number }[] }).versions;
  return { svc, c, host, add, revise, versions, advance: (ms: number) => { t += ms; }, now: () => t };
}

for (const [name, make] of [
  ["memory", () => ({ store: new MemoryStore(), done: () => {} })],
  ["sqlite", () => {
    const dir = mkdtempSync(join(tmpdir(), "amed-pr-ret-"));
    const store = new SqliteStore(join(dir, "s.db"));
    return { store, done: () => { void store.close(); rmSync(dir, { recursive: true, force: true }); } };
  }],
] as const) {
  test(`[${name}] ⚠⚠ a sweep removes the BYTES of superseded, unpinned versions — the current, the shared, and the default-kept survive`, async () => {
    const { store, done } = make();
    try {
      const f = await fixture(store);
      const a = await f.add("A.pdf", pdfOf("a1"));
      const b = await f.add("B.pdf", pdfOf("b1"));
      f.advance(DAY);
      await f.revise(a, pdfOf("a2"));
      await f.revise(b, pdfOf("b2"));
      /* B's v1 is shared: it must survive. */
      const share = await f.svc.createShare({ planroomId: f.c.planroomId, authorization: await f.host(), body: { fileId: b, version: 1 } });
      assert.equal(share.status, 201);

      f.advance(30 * DAY - 1);
      assert.deepEqual((await f.svc.sweepRetention()).removed, [], "a millisecond early is early");
      f.advance(1);
      const r = await f.svc.sweepRetention();
      assert.deepEqual(r.removed, [{ planroomId: f.c.planroomId, fileId: a, version: 1 }], "only A's v1: superseded 30 days, pinned by nothing");
      assert.equal(r.released.length, 1);

      /* ⚠ The row stays and SAYS it was removed; opening it says so too — never a bare 404. */
      const va = await f.versions(a);
      assert.equal(va.find((v) => v.version === 1)!.removedAt, f.now());
      const open = await f.svc.getPdf({ planroomId: f.c.planroomId, fileId: a, version: "1", authorization: await f.host() });
      assert.deepEqual([open.status, open.body], [410, { reason: "removed-by-retention", removedAt: f.now() }]);
      assert.equal((await f.svc.getPdf({ planroomId: f.c.planroomId, fileId: a, authorization: await f.host() })).status, 200, "the CURRENT version was touched");
      assert.equal((await f.versions(b)).find((v) => v.version === 1)!.removedAt, undefined, "⚠⚠ a version a live share names was removed");
      /* The share still serves. */
      assert.equal((await f.svc.resolveShare((share.body as { path: string }).path.slice(3))).ok, true);

      /* Audited. */
      const ev = ((await f.svc.events({ planroomId: f.c.planroomId, authorization: await f.host() })).body as { events: { what: string; who: string }[] }).events;
      assert.ok(ev.some((e) => e.what === "retention" && e.who === "retention"));

      /* The default: keep everything — set it back and nothing more is ever removed. */
      assert.equal((await f.svc.settings({ planroomId: f.c.planroomId, authorization: await f.host(), body: { retentionDays: null } })).status, 200);
      await f.revise(a, pdfOf("a3"));
      f.advance(5000 * DAY);
      assert.deepEqual((await f.svc.sweepRetention()).removed, []);
    } finally { done(); }
  });
}

test("retention is the HOST's setting — Manage cannot shorten how long the team's history is kept", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http, { mode: "invite" });
    await post(pr.url("/invites"), { email: "mo@x", role: "manage" }, bearer(pr.host));
    const mo = await pr.join("mo@x");
    assert.equal((await post(pr.url("/settings"), { retentionDays: 1 }, bearer(mo))).status, 403);
    const r = await post(pr.url("/settings"), { retentionDays: 90, lockMode: "document" }, bearer(pr.host));
    assert.deepEqual([r.status, r.body.retentionDays, r.body.lockMode], [200, 90, "document"]);
    assert.equal((await post(pr.url("/settings"), { retentionDays: 0 }, bearer(pr.host))).status, 400);
  });
});
