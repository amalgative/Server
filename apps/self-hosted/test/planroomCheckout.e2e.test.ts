/**
 * Check-out, check-in and the two lock modes — `docs/PLANROOM.md` §4, §9 step 5, over real
 * HTTP and real WebSockets. `spec.md` §64.15's proof owed, the server's half:
 *
 * **a check-out refuses the second person NAMING THE HOLDER; a drawing lock leaves their
 * markups writable and a whole-document lock does not — on a LIVE connection; a check-in
 * makes a version and a non-holder's check-in is refused.** Plus: a check-out may tighten
 * the lock and never loosen it; breaking a lock is two steps and names the holder it breaks.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "@amalgative/storage";
import { createPlanroomService } from "../src/planrooms.ts";
import { addFile, bearer, connect, get, nextOf, pdf, planroom, post, sendOp, sha, withServer } from "./planroomHelpers.ts";

const checkin = (url: string, ticket: string, body: Buffer, note?: string) =>
  fetch(`${url}?${new URLSearchParams({ sha256: sha(body), ...(note ? { note } : {}) })}`, { method: "PUT", headers: bearer(ticket), body });

test("⚠⚠ a check-out refuses the next person NAMING the holder; only the holder checks in; a check-in makes a version", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http, { mode: "invite" });
    for (const [email, role] of [["sam@x", "markup"], ["kim@x", "markup"], ["vic@x", "view"]] as const) await post(pr.url("/invites"), { email, role }, bearer(pr.host));
    const sam = await pr.join("sam@x");
    const kim = await pr.join("kim@x");
    const vic = await pr.join("vic@x");
    const v1 = pdf("v1");
    const fileId = await addFile(http, pr.id, pr.host, "A-201.pdf", v1);
    const f = (path: string) => pr.url(`/files/${fileId}${path}`);

    assert.equal((await post(f("/checkout"), {}, bearer(vic))).status, 403, "View checked a file out");
    assert.equal((await checkin(f("/checkin"), sam, pdf("v2"))).status, 409, "checked in a file nobody had checked out");
    const took = await post(f("/checkout"), { note: "revising per RFI 12" }, bearer(sam));
    assert.equal(took.status, 200);
    assert.equal(took.body.checkout.holder, "sam@x");
    assert.equal(took.body.checkout.mode, "drawing", "the Plan Room's default");

    const second = await post(f("/checkout"), {}, bearer(kim));
    assert.equal(second.status, 409);
    assert.match(second.body.reason, /^Checked out by sam@x since \d{4}-\d{2}-\d{2} \(drawing lock\)$/, "⚠⚠ the refusal does not NAME the holder");
    const kimIn = await checkin(f("/checkin"), kim, pdf("kim's"));
    assert.equal(kimIn.status, 409);
    assert.match(((await kimIn.json()) as { reason: string }).reason, /Checked out by sam@x .* only they can check it in/);
    assert.equal((await post(f("/undo-checkout"), {}, bearer(kim))).status, 409, "somebody else undid Sam's check-out");
    /* Every member sees who has it. */
    assert.equal((await get(pr.url(), bearer(vic))).body.files[0].checkout.holder, "sam@x");

    /* ⚠ The hash is checked on a check-in exactly as on an upload. */
    const v2 = pdf("v2");
    const bad = await fetch(`${f("/checkin")}?sha256=${sha(v1)}`, { method: "PUT", headers: bearer(sam), body: v2 });
    assert.equal(bad.status, 422);
    assert.equal((await get(pr.url(), bearer(vic))).body.files[0].checkout?.holder, "sam@x", "a refused check-in released the lock");

    const done = await checkin(f("/checkin"), sam, v2, "rev per RFI 12");
    assert.equal(done.status, 200);
    const d = (await done.json()) as { version: number; unchanged: boolean; file: { checkout: unknown; currentVersion: number } };
    assert.deepEqual([d.version, d.unchanged, d.file.checkout, d.file.currentVersion], [2, false, null, 2]);
    const cur = await fetch(f("/pdf"), { headers: bearer(vic) });
    assert.equal(cur.headers.get("x-planroom-version"), "2");
    assert.deepEqual(Buffer.from(await cur.arrayBuffer()), v2);
    /* The old version is kept and openable (§64.1). */
    assert.deepEqual(Buffer.from(await (await fetch(f("/pdf?version=1"), { headers: bearer(vic) })).arrayBuffer()), v1);
    const hist = (await get(f("/versions"), bearer(vic))).body.versions;
    assert.deepEqual(hist.map((v: { version: number; author: string; current: boolean; note?: string }) => [v.version, v.author, v.current, v.note ?? null]), [[2, "sam@x", true, "rev per RFI 12"], [1, "ann@x", false, null]]);
  });
});

test("a check-in of the SAME bytes releases the lock and makes no version — a version means the drawing changed", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const body = pdf("same");
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", body);
    await post(pr.url(`/files/${fileId}/checkout`), {}, bearer(pr.host));
    const r = await checkin(pr.url(`/files/${fileId}/checkin`), pr.host, body);
    const j = (await r.json()) as { version: number | null; unchanged: boolean; file: { checkout: unknown } };
    assert.deepEqual([r.status, j.version, j.unchanged, j.file.checkout], [200, null, true, null]);
  });
});

test("⚠ §64.3: a check-out may TIGHTEN the Plan Room's lock and never loosen it", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const loose = await planroom(http, { lockMode: "drawing" });
    const a = await addFile(http, loose.id, loose.host, "A.pdf", pdf("a"));
    const t = await post(loose.url(`/files/${a}/checkout`), { mode: "document" }, bearer(loose.host));
    assert.equal(t.body.checkout.mode, "document");

    const strict = await planroom(http, { lockMode: "document" });
    const b = await addFile(http, strict.id, strict.host, "B.pdf", pdf("b"));
    const refused = await post(strict.url(`/files/${b}/checkout`), { mode: "drawing" }, bearer(strict.host));
    assert.equal(refused.status, 409, "⚠ a check-out LOOSENED the Plan Room's lock");
    assert.equal((await post(strict.url(`/files/${b}/checkout`), {}, bearer(strict.host))).body.checkout.mode, "document");
  });
});

test("⚠⚠⚠ LIVE: a drawing lock leaves markups open; a whole-document lock refuses everyone but the holder — host included — naming them", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const pr = await planroom(http, { mode: "invite" });
    for (const email of ["sam@x", "kim@x"]) await post(pr.url("/invites"), { email, role: "markup" }, bearer(pr.host));
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const room = `doc:${pr.id}/${fileId}`;
    const sam = await pr.join("sam@x");
    const S = await connect(ws, room, sam, "S");
    const K = await connect(ws, room, await pr.join("kim@x"), "K");
    const H = await connect(ws, room, pr.host, "H");

    /* Drawing lock: Sam holds the PDF, and Kim still marks up. */
    await post(pr.url(`/files/${fileId}/checkout`), { mode: "drawing" }, bearer(sam));
    sendOp(K, fileId, "m-1", "kim@x");
    assert.match(JSON.stringify(await nextOf(S, "op")), /m-1/, "⚠ a DRAWING lock closed the markups");
    await post(pr.url(`/files/${fileId}/undo-checkout`), {}, bearer(sam));

    /* Whole-document lock, taken while Kim and the host are ALREADY connected. */
    await post(pr.url(`/files/${fileId}/checkout`), { mode: "document" }, bearer(sam));
    assert.deepEqual(await nextOf(K, "roomState"), { t: "roomState", readOnly: true, reason: "locked" }, "a live non-holder was not told");
    sendOp(K, fileId, "m-2", "kim@x");
    const refusal = await nextOf(K, "error") as { code: string; message: string; fatal: boolean };
    assert.equal(refusal.code, "document_locked", `⚠⚠⚠ a LIVE non-holder wrote under a whole-document lock: ${JSON.stringify(refusal)}`);
    assert.match(refusal.message, /Checked out by sam@x since .*whole-document lock/, "⚠⚠ the refusal does not NAME the holder");
    assert.equal(refusal.fatal, false, "a lock disconnected the reader instead of refusing the op");
    sendOp(H, fileId, "m-h", "ann@x");
    assert.equal((await nextOf(H, "error") as { code: string }).code, "document_locked", "⚠ the HOST wrote around a whole-document lock");
    /* The holder writes, and it reaches the others. */
    sendOp(S, fileId, "m-3", "sam@x");
    assert.match(JSON.stringify(await nextOf(K, "op")), /m-3/, "the holder's own markups were refused");

    /* A new joiner under the lock is told at once. */
    const K2 = await connect(ws, room, await pr.join("kim@x"), "K2");
    assert.equal(K2.first.t, "welcome");
    assert.deepEqual(await nextOf(K2, "roomState"), { t: "roomState", readOnly: true, reason: "locked" });

    /* Released: writable again, on the same connection, and told so. */
    await post(pr.url(`/files/${fileId}/undo-checkout`), {}, bearer(sam));
    assert.deepEqual(await nextOf(K, "roomState"), { t: "roomState", readOnly: false });
    sendOp(K, fileId, "m-4", "kim@x");
    assert.match(JSON.stringify(await nextOf(S, "op")), /m-4/, "after the lock was released, markups were still refused");
  });
});

test("⚠⚠ breaking a lock: host only, two steps, the warning first, and only the holder the host was shown", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http, { mode: "invite" });
    for (const [email, role] of [["sam@x", "markup"], ["kim@x", "markup"], ["mo@x", "manage"]] as const) await post(pr.url("/invites"), { email, role }, bearer(pr.host));
    const sam = await pr.join("sam@x");
    const kim = await pr.join("kim@x");
    const mo = await pr.join("mo@x");
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const f = (p: string) => pr.url(`/files/${fileId}${p}`);
    await post(f("/checkout"), {}, bearer(sam));

    assert.equal((await post(f("/break-checkout"), { confirm: true, holder: "sam@x" }, bearer(mo))).status, 403, "Manage broke a lock (the host's alone)");
    const preview = await post(f("/break-checkout"), {}, bearer(pr.host));
    assert.equal(preview.status, 409);
    assert.equal(preview.body.checkout.holder, "sam@x");
    assert.equal(preview.body.checkout.stale, false);
    assert.match(preview.body.warning, /discards sam@x's unpublished work/);
    assert.equal((await get(pr.url(), bearer(sam))).body.files[0].checkout.holder, "sam@x", "⚠ the PREVIEW broke the lock");
    assert.equal((await post(f("/break-checkout"), { confirm: true }, bearer(pr.host))).status, 400, "a confirm that does not name the holder");

    /* The lock changes hands between the preview and the confirm: the confirm must not break Kim's. */
    await post(f("/undo-checkout"), {}, bearer(sam));
    await post(f("/checkout"), {}, bearer(kim));
    const stale = await post(f("/break-checkout"), { confirm: true, holder: "sam@x" }, bearer(pr.host));
    assert.equal(stale.status, 409, "⚠⚠ a confirm for Sam broke KIM's lock");
    assert.equal((await get(pr.url(), bearer(kim))).body.files[0].checkout.holder, "kim@x");

    const broke = await post(f("/break-checkout"), { confirm: true, holder: "KIM@x" }, bearer(pr.host));
    assert.equal(broke.status, 200);
    assert.equal(broke.body.broken.holder, "kim@x");
    /* Kim's late check-in is refused — the lock she held is gone. */
    const late = await checkin(f("/checkin"), kim, pdf("kim's"));
    assert.equal(late.status, 409);
    assert.match(((await late.json()) as { reason: string }).reason, /not checked out/);
    const ev = (await get(pr.url("/events"), bearer(pr.host))).body.events.map((e: { what: string }) => e.what);
    assert.ok(ev.includes("break-check-out"), "breaking a lock left no audit");
  });
});

test("a checked-out file cannot be deleted, and the refusal names the holder", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const sam = await pr.join("sam@x");
    await post(pr.url(`/files/${fileId}/checkout`), {}, bearer(sam));
    const r = await post(pr.url(`/files/${fileId}/delete`), {}, bearer(pr.host));
    assert.equal(r.status, 409);
    assert.match(r.body.reason, /Checked out by sam@x/);
  });
});

test("staleness is REPORTED after staleDays and never acted on — the lock is still held", async () => {
  let t = Date.UTC(2026, 8, 1);
  const store = new MemoryStore();
  const svc = createPlanroomService({ store, secret: "k".repeat(64), hostCode: "", dataDir: "/nonexistent", now: () => t });
  const c = (await svc.create({ title: "T", identity: "ann@x", mode: "open", staleDays: 7 }, { admin: true })).body as { planroomId: string; code: string; hostKey: string };
  const host = ((await svc.join({ code: c.code, identity: "ann@x", hostKey: c.hostKey })).body as { ticket: string }).ticket;
  const sam = ((await svc.join({ code: c.code, identity: "sam@x" })).body as { ticket: string }).ticket;
  const body = new Uint8Array(Buffer.from("%PDF-1.4 x"));
  const hash = (await import("node:crypto")).createHash("sha256").update(body).digest("hex");
  const added = (await svc.addFile({ planroomId: c.planroomId, folder: "/", name: "A.pdf", claimedSha256: hash, note: null, bytes: body, sha256: hash, authorization: `Bearer ${host}` })).body as { fileId: string };
  await svc.checkout({ planroomId: c.planroomId, fileId: added.fileId, authorization: `Bearer ${sam}`, body: {} });
  /* Tickets live ten minutes; the host re-joins to look, as Redline would. */
  const look = async () => {
    const tk = ((await svc.join({ code: c.code, identity: "ann@x", hostKey: c.hostKey })).body as { ticket: string }).ticket;
    return ((await svc.summary({ planroomId: c.planroomId, authorization: `Bearer ${tk}` })).body as { files: { checkout: { holder: string; stale: boolean } | null }[] }).files[0]!.checkout;
  };
  t += 7 * 86_400_000 - 1;
  assert.equal((await look())?.stale, false);
  t += 1;
  const after = await look();
  assert.equal(after?.stale, true, "a 7-day-old check-out was not reported stale");
  assert.equal(after?.holder, "sam@x", "⚠⚠ a stale lock EVAPORATED — §64.3: breakable, never broken");
  t += 365 * 86_400_000;
  assert.equal((await look())?.holder, "sam@x", "a year on, the lock is still held");
});
