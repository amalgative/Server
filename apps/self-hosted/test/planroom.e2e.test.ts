/**
 * The Plan Room over real HTTP and real WebSockets — `docs/PLANROOM.md` §9 step 4.
 *
 * The step's gate: **a Plan Room room refuses the server join code; a ticket for one Plan
 * Room is refused by another's rooms and by Huddle's routes, and a Huddle ticket by the
 * Plan Room's.** Plus the rules that fail quietly: who may create, the join's refusal
 * order, a hash that does not match what arrived, the CORS preflight naming every method,
 * a removed member keeping access until their next join.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import {
  ADMIN, addFile, bearer, connect, get, nextOf, pdf, planroom, post, sendOp, sha, upload, withServer,
} from "./planroomHelpers.ts";

test("⚠ who may create: the admin, the shared host code, a personal host code — nobody else", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    assert.equal((await post(`${http}/planrooms`, { title: "T", identity: "eve@x" })).status, 403, "created with no credential at all");
    assert.deepEqual((await post(`${http}/planrooms`, { title: "T", identity: "eve@x", hostCode: "WRONG" })).body, { reason: "not-a-host" });
    assert.equal((await post(`${http}/planrooms`, { title: "T", identity: "eve@x", hostCode: "SHARED-HOST" })).status, 201, "the shared host code was refused");
    const added = await post(`${http}/admin/huddle-hosts`, { identity: "cy@x" }, bearer(ADMIN));
    assert.equal(added.status, 201);
    assert.equal((await post(`${http}/planrooms`, { title: "T", identity: "CY@x", hostCode: added.body.code })).status, 201, "an added host was refused with their own code");
    assert.equal((await post(`${http}/planrooms`, { title: "T", identity: "eve@x", hostCode: added.body.code })).status, 403, "⚠ somebody else's personal code worked");
    /* ⚠ Strict: an unknown field is a refusal, never ignored. */
    assert.equal((await post(`${http}/planrooms`, { title: "T", identity: "a", lockmode: "document" }, bearer(ADMIN))).status, 400);
  }, { hostCode: "SHARED-HOST" });
});

test("⚠⚠ join: a code that matches nothing answers like a wrong one; only a right code learns of a password or a deletion", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const pr = await planroom(http, { mode: "invite", password: "hunter2" });
    const nope = await post(`${http}/planrooms/join`, { code: "AAAA-BBBB-CCCC", identity: "x@x", password: "hunter2" });
    assert.deepEqual([nope.status, nope.body], [401, { reason: "bad-code" }]);
    assert.deepEqual((await post(`${http}/planrooms/join`, { code: pr.code, identity: "x@x" })).body, { reason: "password-required" });
    assert.deepEqual((await post(`${http}/planrooms/join`, { code: pr.code, identity: "x@x", password: "no" })).body, { reason: "password-wrong" });
    assert.deepEqual((await post(`${http}/planrooms/join`, { code: pr.code, identity: "x@x", password: "hunter2" })).body, { reason: "not-invited" });
    /* A code typed sloppily is still the code. */
    const inv = await post(pr.url("/invites"), { email: "Bob@X", role: "markup" }, bearer(pr.host));
    assert.equal(inv.status, 200);
    const bob = await post(`${http}/planrooms/join`, { code: pr.code.toLowerCase().replace(/-/g, " "), identity: " bob@x ", password: "hunter2" });
    assert.equal(bob.status, 200);
    assert.equal(bob.body.role, "markup");
    assert.equal(bob.body.verified, false, "⚠ a self-hosted name must never read as verified");
    assert.deepEqual(bob.body.storedAt, { kind: "self-hosted", folder: realpathSync(dataDir) }, "§64.14: where the data is, stated");
    /* ⚠ The host is whoever holds the KEY — typing the host's name makes nobody host. */
    const fake = await post(`${http}/planrooms/join`, { code: pr.code, identity: "ann@x", password: "hunter2" });
    assert.equal(fake.body.reason ?? fake.body.role, "not-invited");
    /* Deleted: a right code learns it; a wrong one still learns nothing. */
    assert.equal((await post(pr.url("/delete"), {}, bearer(pr.host))).status, 200);
    const gone = await post(`${http}/planrooms/join`, { code: pr.code, identity: "bob@x", password: "hunter2" });
    assert.equal(gone.status, 410);
    assert.equal(gone.body.reason, "deleted");
    assert.equal((await get(pr.url(), bearer(bob.body.ticket))).status, 410);
  });
});

test("⚠⚠⚠ THE GATE: a Plan Room room is opened by ITS ticket only — never the server code, another Plan Room's ticket, or a Huddle's", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const A = await planroom(http);
    const B = await planroom(http);
    const fa = await addFile(http, A.id, A.host, "A-101.pdf", pdf("a"));
    const room = `doc:${A.id}/${fa}`;

    /* The control: the right ticket is admitted. */
    const ok = await connect(ws, room, await A.join("bob@x"), "ok");
    assert.equal(ok.first.t, "welcome");

    const refused = async (token: string, r: string, why: string) => {
      const c = await connect(ws, r, token, `x-${Math.random()}`);
      assert.equal(c.first.t, "error", `⚠⚠⚠ ${why}: ${JSON.stringify(c.first)}`);
      assert.equal((c.first as { fatal?: boolean }).fatal, true);
    };
    await refused("LAN-CODE", room, "the SERVER join code opened a Plan Room's file");
    await refused("LAN-CODE", `project:${A.id}`, "the SERVER join code opened a Plan Room's control room");
    await refused(await B.join("bob@x"), room, "another Plan Room's ticket opened this one's file");
    await refused(A.host, `doc:${A.id}/f-zzzzzzzzzzzz`, "a ticket opened a room for a file nobody added");
    await refused(A.host, `doc:${A.id}/A-101`, "a malformed Plan Room room was admitted");

    /* A Huddle ticket is a different ticket, signed with a different key. */
    const h = await post(`${http}/huddles`, { title: "R", identity: "ann@x", mode: "open" }, bearer(ADMIN));
    const hj = await post(`${http}/huddles/join`, { code: h.body.code, identity: "ann@x", hostKey: h.body.hostKey });
    await refused(hj.body.ticket, room, "a HUDDLE ticket opened a Plan Room file");
    assert.equal((await get(A.url(), bearer(hj.body.ticket))).status, 401, "a Huddle ticket read a Plan Room");
    /* ...and the reverse: a Plan Room ticket opens no Huddle. */
    assert.equal((await get(`${http}/huddles/${h.body.huddleId}/invites`, bearer(A.host))).status, 401, "a Plan Room ticket read a Huddle");
    await refused(A.host, `project:${h.body.huddleId}`, "a Plan Room ticket opened a Huddle's control room");
    /* ...and a ticket for one Plan Room reads nothing of another over HTTP. */
    assert.equal((await get(B.url(), bearer(A.host))).status, 403);
  }, { joinCode: "LAN-CODE" });
});

test("files: added by Manage with the RIGHT hash, fetched with an ETag, and the tree comes back whole", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http, { mode: "invite" });
    await post(pr.url("/invites"), { email: "mark@x", role: "markup" }, bearer(pr.host));
    await post(pr.url("/invites"), { email: "vic@x", role: "view" }, bearer(pr.host));
    const markup = await pr.join("mark@x");
    const view = await pr.join("vic@x");
    const body = pdf("level 2");

    assert.equal((await upload(http, pr.id, markup, "A-201.pdf", body)).status, 403, "Markup added a file (Manage's job)");
    assert.equal((await upload(http, pr.id, view, "A-201.pdf", body)).status, 403);
    /* ⚠⚠ The hash is required, and a wrong one stores NOTHING. */
    assert.equal((await upload(http, pr.id, pr.host, "A-201.pdf", body, { hash: null })).status, 400);
    const wrong = await upload(http, pr.id, pr.host, "A-201.pdf", body, { hash: sha(pdf("something else")) });
    assert.equal(wrong.status, 422);
    assert.equal(((await get(pr.url(), bearer(pr.host))).body.files as unknown[]).length, 0, "⚠⚠ a mismatched upload was stored anyway");
    assert.equal((await upload(http, pr.id, pr.host, "notes.txt", Buffer.from("hello"))).status, 415);

    assert.equal((await post(pr.url("/folders"), { path: "/Arch" }, bearer(markup))).status, 403);
    assert.equal((await post(pr.url("/folders"), { path: "/Arch" }, bearer(pr.host))).status, 200);
    assert.equal((await post(pr.url("/folders"), { path: "/Arch/../x" }, bearer(pr.host))).status, 400);
    const up = await upload(http, pr.id, pr.host, "A-201.pdf", body, { folder: "/Arch", note: "issued set" });
    assert.equal(up.status, 201);
    const { fileId } = (await up.json()) as { fileId: string };
    assert.match(fileId, /^f-[a-z2-7]{12}$/, "the server mints the file id");
    assert.equal((await upload(http, pr.id, pr.host, "a-201.PDF", pdf("x"), { folder: "/Arch" })).status, 409, "two files one person reads as one name");

    const tree = await get(pr.url(), bearer(view));
    assert.equal(tree.status, 200);
    assert.deepEqual(tree.body.folders, ["/", "/Arch"]);
    assert.deepEqual(tree.body.files, [{ fileId, folder: "/Arch", name: "A-201.pdf", position: 0, currentVersion: 1, pdfHash: sha(body), bytes: body.length, checkout: null }]);
    assert.equal(tree.body.role, "view");
    assert.equal(tree.body.lockMode, "drawing");
    assert.equal(tree.body.retentionDays, null, "the default is keep everything");

    const dl = await fetch(pr.url(`/files/${fileId}/pdf`), { headers: bearer(view) });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("etag"), `"${sha(body)}"`);
    assert.equal(dl.headers.get("x-planroom-version"), "1");
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), body);
    const again = await fetch(pr.url(`/files/${fileId}/pdf`), { headers: { ...bearer(view), "if-none-match": `"${sha(body)}"` } });
    assert.equal(again.status, 304, "a copy the reader already has was sent again");
    assert.equal((await fetch(pr.url(`/files/${fileId}/pdf?version=2`), { headers: bearer(view) })).status, 404);

    const hist = await get(pr.url(`/files/${fileId}/versions`), bearer(view));
    assert.deepEqual(hist.body.versions, [{ version: 1, author: "ann@x", at: hist.body.versions[0].at, note: "issued set", bytes: body.length, pdfHash: sha(body), current: true }]);

    /* Rename / move keep the id — and so the markups. */
    assert.equal((await post(pr.url(`/files/${fileId}/update`), { name: "A-201 L2.pdf", folder: "/" }, bearer(markup))).status, 403);
    const moved = await post(pr.url(`/files/${fileId}/update`), { name: "A-201 L2.pdf", folder: "/" }, bearer(pr.host));
    assert.equal(moved.status, 200);
    assert.equal(moved.body.fileId, fileId);
    assert.equal((await post(pr.url("/folders/delete"), { path: "/Arch" }, bearer(pr.host))).status, 200, "an emptied folder could not be deleted");

    assert.equal((await post(pr.url(`/files/${fileId}/delete`), {}, bearer(markup))).status, 403);
    assert.equal((await post(pr.url(`/files/${fileId}/delete`), {}, bearer(pr.host))).status, 200);
    assert.equal((await fetch(pr.url(`/files/${fileId}/pdf`), { headers: bearer(view) })).status, 404);
  });
});

test("⚠ roles are what they are NOW: a removed member loses the Plan Room at their next call, and a live connection is dropped", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const pr = await planroom(http, { mode: "invite" });
    await post(pr.url("/invites"), { email: "bob@x", role: "markup" }, bearer(pr.host));
    await post(pr.url("/invites"), { email: "mo@x", role: "manage" }, bearer(pr.host));
    const bob = await pr.join("bob@x");
    const mo = await pr.join("mo@x");
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const live = await connect(ws, `doc:${pr.id}/${fileId}`, bob, "bob-1");
    assert.equal(live.first.t, "welcome");

    /* ⚠ Manage cannot mint Manage, nor strip a peer who has it. */
    assert.equal((await post(pr.url("/invites"), { email: "eve@x", role: "manage" }, bearer(mo))).status, 403);
    assert.equal((await post(pr.url("/invites/remove"), { email: "mo@x" }, bearer(mo))).status, 403);

    const removed = await post(pr.url("/invites/remove"), { email: "bob@x" }, bearer(mo));
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.disconnected, ["bob@x"]);
    const kicked = await nextOf(live, "error");
    assert.equal((kicked as { fatal?: boolean }).fatal, true);
    /* His ticket still has minutes on it — it must not matter. */
    assert.equal((await get(pr.url(), bearer(bob))).status, 403, "⚠⚠ a removed member read the Plan Room on a still-valid ticket");
    assert.equal((await post(`${http}/planrooms/join`, { code: pr.code, identity: "bob@x" })).body.reason, "not-invited");
  });
});

test("⚠ View is read-only on the socket; Markup's markups reach others; the control room carries no markups", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const pr = await planroom(http, { mode: "open", openRole: "view" });
    await post(pr.url("/invites"), { email: "mk@x", role: "markup" }, bearer(pr.host));
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const room = `doc:${pr.id}/${fileId}`;
    const V = await connect(ws, room, await pr.join("walk-in@x"), "V");
    const M = await connect(ws, room, await pr.join("mk@x"), "M");
    sendOp(V, fileId, "m-v", "walk-in@x");
    assert.match(JSON.stringify(await nextOf(V, "error")), /read-only|View/);
    sendOp(M, fileId, "m-1", "mk@x");
    assert.match(JSON.stringify(await nextOf(V, "op")), /m-1/);
    const ctl = await connect(ws, `project:${pr.id}`, pr.host, "ctl");
    assert.equal(ctl.first.t, "welcome", "the control room carries presence");
    sendOp(ctl, fileId, "m-c", "ann@x");
    assert.match(JSON.stringify(await nextOf(ctl, "error")), /control room carries no markups/);
  });
});

test("⚠ the CORS preflight names EVERY method a /planrooms route uses, and If-None-Match; ETag is exposed", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pre = await fetch(`${http}/planrooms/pr-aaaaaaaaaaaaaaaa/files`, { method: "OPTIONS", headers: { origin: "tauri://localhost", "access-control-request-method": "PUT" } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    const methods = (pre.headers.get("access-control-allow-methods") ?? "").split(/,\s*/);
    for (const m of ["GET", "POST", "PUT"]) assert.ok(methods.includes(m), `⚠ the preflight omits ${m}`);
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /if-none-match/);
    assert.equal(pre.headers.get("access-control-allow-credentials"), null, "credentials must never be allowed with *");
    const pr = await planroom(http);
    const r = await fetch(pr.url(), { headers: { ...bearer(pr.host), origin: "tauri://localhost" } });
    assert.match(r.headers.get("access-control-expose-headers") ?? "", /etag/);
  });
});

test("admin: lists Plan Rooms (never a hash) and re-issues a lost host key, which makes the new key the host and the old one nobody", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    assert.equal((await get(`${http}/admin/planrooms`)).status, 401);
    const list = await get(`${http}/admin/planrooms`, bearer(ADMIN));
    assert.equal(list.body.planrooms.length, 1);
    assert.doesNotMatch(JSON.stringify(list.body), /scrypt|Hash/);
    const re = await post(`${http}/admin/planrooms/${pr.id}/rekey`, {}, bearer(ADMIN));
    assert.equal(re.status, 200);
    assert.equal((await post(`${http}/planrooms/join`, { code: pr.code, identity: "ann@x", hostKey: pr.hostKey })).body.role, "markup", "the OLD host key still made its holder host");
    assert.equal((await post(`${http}/planrooms/join`, { code: pr.code, identity: "ann@x", hostKey: re.body.hostKey })).body.role, "host");
  });
});
