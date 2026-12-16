/**
 * Plan Room share links — `docs/PLANROOM.md` §7, §9 step 6, `spec.md` §64.12, over real HTTP.
 *
 * The step's gate: **the token is shown once and stored only as a hash; the password is
 * scrypt, never the link table's SHA-256; a `/d/` or `/p/` token is refused at `/s/` and a
 * share token everywhere else; revoked and expired answer exactly as unknown.** Plus: a link
 * names the BYTES it was minted for, no-download is `inline` and nothing more, and `/s/`
 * answers no cross-origin reader.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { MemoryPublishedLinkStore, MemoryStore } from "@amalgative/storage";
import { createPlanroomService } from "../src/planrooms.ts";
import { ADMIN, addFile, bearer, get, pdf, planroom, post, sha, withServer } from "./planroomHelpers.ts";

const form = (url: string, password: string) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }).toString() });

test("⚠⚠ a share: Manage mints it, the token is shown ONCE, and it serves the version it NAMED — not a newer one", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const v1 = pdf("issued");
    const fileId = await addFile(http, pr.id, pr.host, "A-201.pdf", v1);
    const markup = await pr.join("mk@x");
    assert.equal((await post(pr.url("/shares"), { fileId }, bearer(markup))).status, 403, "Markup minted a public link (Manage's job)");

    const s = await post(pr.url("/shares"), { fileId }, bearer(pr.host));
    assert.equal(s.status, 201);
    assert.equal(s.body.version, 1);
    assert.match(s.body.path, /^\/s\/[A-Za-z0-9_-]{40,}$/);
    const token = s.body.path.slice(3);

    /* Nothing ever shows the token again — not the list, not the admin's list. */
    const listed = await get(pr.url("/shares"), bearer(pr.host));
    assert.equal(listed.body.shares.length, 1);
    assert.ok(!JSON.stringify(listed.body).includes(token), "⚠⚠ the token was shown twice");
    assert.ok(!JSON.stringify((await get(`${http}/admin/links`, bearer(ADMIN))).body).includes(token));

    const r = await fetch(`${http}${s.body.path}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/pdf");
    assert.match(r.headers.get("content-disposition") ?? "", /^attachment; filename="A-201\.pdf"$/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.match(r.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("access-control-allow-origin"), null, "⚠ /s/ answered a cross-origin reader");
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), v1);

    /* A new version is checked in. The link keeps serving what it was minted for. */
    await post(pr.url(`/files/${fileId}/checkout`), {}, bearer(pr.host));
    const v2 = pdf("revised");
    await fetch(pr.url(`/files/${fileId}/checkin?sha256=${sha(v2)}`), { method: "PUT", headers: bearer(pr.host), body: v2 });
    assert.deepEqual(Buffer.from(await (await fetch(`${http}${s.body.path}`)).arrayBuffer()), v1, "⚠⚠ an old link silently began serving a newer drawing");
    assert.equal((await get(pr.url("/shares"), bearer(pr.host))).body.shares[0].accessCount, 2, "opens are counted");
  });
});

test("⚠ no-download is `inline` — a request, not a lock — and the dialog's sentence is the client's job", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const s = await post(pr.url("/shares"), { fileId, noDownload: true }, bearer(pr.host));
    const r = await fetch(`${http}${s.body.path}`);
    assert.match(r.headers.get("content-disposition") ?? "", /^inline;/);
  });
});

test("⚠⚠ a password is scrypt on the Plan Room's row — the link table's unsalted SHA-256 field stays EMPTY — and validity comes first", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, dataDir }) => {
    const pr = await planroom(http);
    const body = pdf("secret set");
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", body);
    const s = await post(pr.url("/shares"), { fileId, password: "correct horse" }, bearer(pr.host));
    assert.equal(s.body.hasPassword, true);
    const url = `${http}${s.body.path}`;

    const first = await fetch(url);
    assert.equal(first.status, 401);
    assert.match(await first.text(), /needs a password/);
    assert.equal((await form(url, "wrong")).status, 401);
    const ok = await form(url, "correct horse");
    assert.equal(ok.status, 200);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), body);

    const admin = (await get(`${http}/admin/links`, bearer(ADMIN))).body.links.find((l: { id: string }) => l.id === s.body.id);
    assert.equal(admin.hasPassword, false, "⚠⚠ the password went into the link row's unsalted SHA-256 field");
    const db = new DatabaseSync(join(dataDir, "rooms.db"), { readOnly: true });
    try {
      const row = db.prepare("SELECT password_hash FROM planroom_shares WHERE link_id = ?").get(s.body.id) as { password_hash: string };
      assert.match(row.password_hash, /^scrypt\$16384\$8\$1\$/, "the share password is not scrypt");
      assert.ok(!row.password_hash.includes("correct horse"));
    } finally { db.close(); }

    /* ⚠ Revoked: the password form is NOT offered — a dead link is never a password oracle. */
    assert.equal((await post(pr.url("/shares/revoke"), { id: s.body.id }, bearer(pr.host))).status, 200);
    const dead = await form(url, "correct horse");
    assert.equal(dead.status, 404);
    assert.match(await dead.text(), /no longer available/);
  });
});

test("⚠⚠ each route serves its own capability only: /s/ refuses /p/ and /d/ tokens, and /p/ and /d/ refuse a share token", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    const share = await post(pr.url("/shares"), { fileId }, bearer(pr.host));
    const shareToken = share.body.path.slice(3);
    const mint = (capability: string) => post(`${http}/admin/links`, {
      capability, targetId: "sheet-1", createdBy: "admin", contentType: "application/pdf", bytesBase64: pdf("published").toString("base64"),
    }, bearer(ADMIN));
    const viewSheet = await mint("viewSheet");
    const download = await mint("downloadArtifact");
    assert.equal(viewSheet.status, 201);

    assert.equal((await fetch(`${http}/s/${viewSheet.body.token}`)).status, 404, "⚠⚠ /s/ served a /p/ token");
    assert.equal((await fetch(`${http}/s/${download.body.token}`)).status, 404, "⚠⚠ /s/ served a downloadArtifact token");
    assert.equal((await fetch(`${http}/p/${shareToken}`)).status, 404, "⚠⚠ /p/ served a Plan Room share");
    assert.equal((await fetch(`${http}/d/${shareToken}`)).status, 404, "⚠⚠ /d/ served a Plan Room share");
    assert.equal((await fetch(`${http}/s/${shareToken}`)).status, 200, "the control");
    /* A token nobody minted answers exactly as the revoked one did. */
    const unknown = await fetch(`${http}/s/${"A".repeat(43)}`);
    assert.equal(unknown.status, 404);
    assert.match(await unknown.text(), /no longer available/);
  });
});

test("an expiry must be in the future, and once it passes the link answers as unknown; a deleted file takes its links", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const pr = await planroom(http);
    const fileId = await addFile(http, pr.id, pr.host, "A.pdf", pdf("a"));
    assert.equal((await post(pr.url("/shares"), { fileId, expiresAt: Date.now() - 1 }, bearer(pr.host))).status, 400);
    const soon = await post(pr.url("/shares"), { fileId, expiresAt: Date.now() + 1200 }, bearer(pr.host));
    assert.equal((await fetch(`${http}${soon.body.path}`)).status, 200);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await fetch(`${http}${soon.body.path}`)).status, 404, "an expired link still served");

    const live = await post(pr.url("/shares"), { fileId }, bearer(pr.host));
    assert.equal((await post(pr.url(`/files/${fileId}/delete`), {}, bearer(pr.host))).status, 200);
    assert.equal((await fetch(`${http}${live.body.path}`)).status, 404, "a link outlived the file it names");
    assert.equal((await get(pr.url("/shares"), bearer(pr.host))).body.shares.length, 0, "the deleted file's links were left in the list");
  });
});

test("a share names a version that exists — and a Plan Room cannot revoke another's link by id", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const A = await planroom(http);
    const B = await planroom(http);
    const fa = await addFile(http, A.id, A.host, "A.pdf", pdf("a"));
    assert.equal((await post(A.url("/shares"), { fileId: fa, version: 7 }, bearer(A.host))).status, 404);
    const s = await post(A.url("/shares"), { fileId: fa }, bearer(A.host));
    assert.equal((await post(B.url("/shares/revoke"), { id: s.body.id }, bearer(B.host))).status, 404, "⚠ another Plan Room's host revoked this link");
    assert.equal((await fetch(`${http}${s.body.path}`)).status, 200);
  });
});

test("⚠⚠ the capability is checked on its OWN: a link row naming a real share, with its token, but another capability, serves nothing", async () => {
  /* Through HTTP this cannot be staged — every other layer (the target grammar, the share
     row) also refuses — so the capability check is tested alone, against the service. */
  const store = new MemoryStore();
  const links = new MemoryPublishedLinkStore();
  const svc = createPlanroomService({ store, secret: "k".repeat(64), hostCode: "", dataDir: "/nonexistent", links: { store: links, workspaceId: "w" } });
  const c = (await svc.create({ title: "T", identity: "ann@x", mode: "open" }, { admin: true })).body as { planroomId: string; code: string; hostKey: string };
  const host = `Bearer ${((await svc.join({ code: c.code, identity: "ann@x", hostKey: c.hostKey })).body as { ticket: string }).ticket}`;
  const body = new Uint8Array(Buffer.from("%PDF-1.4 x"));
  const hash = createHash("sha256").update(body).digest("hex");
  const { fileId } = (await svc.addFile({ planroomId: c.planroomId, folder: "/", name: "A.pdf", claimedSha256: hash, note: null, bytes: body, sha256: hash, authorization: host })).body as { fileId: string };
  const share = (await svc.createShare({ planroomId: c.planroomId, authorization: host, body: { fileId } })).body as { id: string; path: string };
  const token = share.path.slice(3);
  assert.equal((await svc.resolveShare(token)).ok, true, "the control");
  const row = (await links.listLinks("w")).find((l) => l.id === share.id)!;
  await links.saveLink({ ...row, capability: "downloadArtifact" });
  assert.deepEqual(await svc.resolveShare(token), { ok: false, reason: "wrong-capability" }, "⚠⚠ /s/ served a link minted for another capability");
});
