/**
 * The Huddle seam — `docs/PLANROOM.md` §9 step 8, `spec.md` §64.4 — over real HTTP and real
 * WebSockets. §64.15's proof owed, the server's half:
 *
 * **a Huddle started from a file comes back as a MARKUP SET on the version it reviewed and
 * NOT as a new version.** Plus: the Huddle's documents are the versions' bytes with no
 * re-upload and say which version they are; starting one needs the server's Huddle right
 * as well as Plan Room Manage; the markup set outlives the Huddle's purge; a later check-in
 * does not move it ("reviewed at v1; current is v2").
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { addFile, bearer, connect, get, nextOf, pdf, planroom, post, sendOp, sha, withServer } from "./planroomHelpers.ts";

test("⚠⚠⚠ start a Huddle from versions, mark up, finish — the markups come back as a markup set on the REVIEWED version, and no version is made", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const pr = await planroom(http, { mode: "invite" });
    await post(pr.url("/invites"), { email: "mo@x", role: "manage" }, bearer(pr.host));
    await post(pr.url("/invites"), { email: "mk@x", role: "markup" }, bearer(pr.host));
    const v1 = pdf("A v1");
    const a = await addFile(http, pr.id, pr.host, "A-201.pdf", v1);
    const b = await addFile(http, pr.id, pr.host, "S-101.pdf", pdf("S v1"));
    const body = { title: "Level 2 coordination", files: [{ fileId: a, version: 1 }, { fileId: b }], mode: "open" };

    assert.equal((await post(pr.url("/huddles"), body, bearer(await pr.join("mk@x")))).status, 403, "Markup started a Huddle");
    /* ⚠ Plan Room Manage is not the server's Huddle right: without a host code or the admin, refused. */
    const mo = await pr.join("mo@x");
    const noRight = await post(pr.url("/huddles"), body, bearer(mo));
    assert.deepEqual([noRight.status, noRight.body], [403, { reason: "not-a-host" }], "⚠⚠ a Plan Room role created a Huddle without the server's say-so");
    assert.equal((await post(pr.url("/huddles"), { ...body, hostCode: "HOSTS", files: [{ fileId: a, version: 9 }] }, bearer(mo))).status, 404, "a version that does not exist was reviewed");

    const started = await post(pr.url("/huddles"), { ...body, hostCode: "HOSTS" }, bearer(mo));
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const { huddleId, code, hostKey, documents } = started.body;
    assert.deepEqual(documents.map((d: { docId: string; name: string; version: number }) => [d.docId, d.name, d.version]), [
      [`${a}-v1`, "A-201 (v1).pdf", 1],
      [`${b}-v1`, "S-101 (v1).pdf", 1],
    ], "every sheet must say which version it reviews");

    /* The Huddle's document IS the version's bytes — no re-upload happened. */
    const host = (await post(`${http}/huddles/join`, { code, identity: "mo@x", hostKey })).body.ticket as string;
    const docPdf = await fetch(`${http}/huddles/${huddleId}/documents/${a}-v1/pdf`, { headers: bearer(host) });
    assert.equal(docPdf.headers.get("etag"), `"${sha(v1)}"`);
    assert.deepEqual(Buffer.from(await docPdf.arrayBuffer()), v1);
    const reviews = (await get(pr.url(`/files/${a}/versions`), bearer(pr.host))).body.reviews;
    assert.deepEqual(reviews.map((r: { version: number; huddleId: string }) => [r.version, r.huddleId]), [[1, huddleId]]);

    /* Two markups on A in the Huddle, then finish. */
    const room = `doc:${huddleId}/${a}-v1`;
    const H = await connect(ws, room, host, "H");
    const W = await connect(ws, room, (await post(`${http}/huddles/join`, { code, identity: "walk@x" })).body.ticket, "W");
    sendOp(H, `${a}-v1`, "m-1", "mo@x");
    sendOp(H, `${a}-v1`, "m-2", "mo@x");
    await nextOf(W, "op");
    await nextOf(W, "op");

    /* ⚠ Meanwhile the drawing is revised in the Plan Room: v2. The review is still of v1. */
    await post(pr.url(`/files/${a}/checkout`), {}, bearer(pr.host));
    const v2 = pdf("A v2");
    assert.equal((await fetch(pr.url(`/files/${a}/checkin?sha256=${sha(v2)}`), { method: "PUT", headers: bearer(pr.host), body: v2 })).status, 200);

    assert.equal((await post(`${http}/huddles/${huddleId}/finish`, {}, bearer(host))).status, 200);
    assert.equal((await post(`${http}/huddles/${huddleId}/complete`, { artifacts: [] }, bearer(host))).status, 200);

    const after = (await get(pr.url(`/files/${a}/versions`), bearer(pr.host))).body;
    assert.equal(after.currentVersion, 2, "⚠⚠ the review changed which version is current");
    assert.deepEqual(after.versions.map((v: { version: number }) => v.version), [2, 1], "⚠⚠⚠ a finished review MINTED A VERSION — §64.4 says it must not");
    assert.equal(after.markupSets.length, 1);
    const set = after.markupSets[0];
    assert.deepEqual([set.version, set.huddleId, set.round, set.markups, set.name], [1, huddleId, 1, 2, "Huddle: Level 2 coordination, Round 1 — 2 markups"], "the set is not on the version that was reviewed");
    const json = await get(pr.url(`/markup-sets/${set.id}`), bearer(await pr.join("mk@x")));
    assert.equal(json.status, 200);
    assert.match(JSON.stringify(json.body), /m-1.*m-2|m-2.*m-1/);
    /* S-101 was reviewed too, with nothing on it: an honest "0 markups", not a missing set. */
    const sSets = (await get(pr.url(`/files/${b}/versions`), bearer(pr.host))).body.markupSets;
    assert.equal(sSets[0].name, "Huddle: Level 2 coordination, Round 1 — 0 markups");

    /* Idempotent: attaching again makes nothing new. */
    assert.deepEqual((await post(pr.url("/markup-sets/attach"), {}, bearer(mo))).body, { attached: [] });

    /* ⚠ The Huddle is deleted; the markup set belongs to the Plan Room now, and so do the bytes. */
    assert.equal((await post(`${http}/huddles/${huddleId}/delete`, {}, bearer(host))).status, 200);
    assert.equal((await get(pr.url(`/markup-sets/${set.id}`), bearer(pr.host))).status, 200, "⚠⚠ a Huddle purge took the Plan Room's markup set");
    const stillV1 = await fetch(pr.url(`/files/${a}/pdf?version=1`), { headers: bearer(pr.host) });
    assert.deepEqual(Buffer.from(await stillV1.arrayBuffer()), v1, "⚠⚠ a Huddle purge took a PDF the Plan Room still names");

    /* Manage may take a set off the Plan Room (the untick, after the fact). */
    assert.equal((await post(pr.url(`/markup-sets/${set.id}/delete`), {}, bearer(mo))).status, 200);
    assert.equal((await get(pr.url(`/markup-sets/${set.id}`), bearer(pr.host))).status, 404);
  }, { hostCode: "HOSTS" });
});
