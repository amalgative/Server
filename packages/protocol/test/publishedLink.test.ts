/**
 * Published links — `amalgative_manage` §14.3, `docs/hosting.md` §2.7's "largest
 * new attack surface in the family".
 *
 * ⚠ Every test here is written in the direction that matters. The question is never
 * "does a valid link work", it is "what does an invalid one tell somebody who is
 * probing", and the answers are the design: a dead link is never a password oracle,
 * an unknown token and a wrong one are indistinguishable, and the person is told
 * only what they can act on.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hashSecret,
  linkVerdict,
  refusalMessage,
  secretMatches,
  PublishedLinkSchema,
  type PublishedLink,
  PublishedArtifactSchema,
  type PublishedArtifact,
  artifactHeaders,
  safeFilename,
  refusalStatus,
  MAX_ARTIFACT_BYTES,
} from "../src/index.ts";

const NOW = 1_800_000_000_000;

const link = (over: Partial<PublishedLink> = {}): PublishedLink =>
  PublishedLinkSchema.parse({
    id: "lnk_1",
    workspaceId: "wsp_1",
    tokenHash: hashSecret("the-token"),
    capability: "viewSheet",
    targetId: "sht_1",
    createdAt: NOW - 1000,
    createdBy: "ann@x",
    ...over,
  });

test("a live link is allowed, and that is the control for everything below", () => {
  const v = linkVerdict(link(), { capability: "viewSheet" }, NOW);
  assert.equal(v.ok, true);
});

test("⚠ an UNKNOWN token and a wrong one are the same answer", () => {
  // Anything else is a way to ask "did this link ever exist".
  assert.deepEqual(linkVerdict(null, { capability: "viewSheet" }, NOW), { ok: false, reason: "unknown" });
});

test("⚠ a REVOKED link is refused before its password is considered", () => {
  // Otherwise a dead link is a password oracle: a probe learns "wrong password",
  // which says the link was real and the password was the only thing missing.
  //
  // ⚠ **The password supplied here must be WRONG, and the first draft of this test
  // supplied the right one** — which produces "revoked" whichever order the checks
  // run in, so the test passed over a mutation that moved the password first. The
  // probe has to be the one an attacker would make.
  const dead = link({ revokedAt: NOW - 1, passwordHash: hashSecret("hunter2") });
  assert.deepEqual(linkVerdict(dead, { capability: "viewSheet", password: "wrong" }, NOW), {
    ok: false,
    reason: "revoked",
  });
  // And with no password at all — "password-required" would be the same leak.
  assert.deepEqual(linkVerdict(dead, { capability: "viewSheet" }, NOW), { ok: false, reason: "revoked" });
});

test("⚠ an EXPIRED link is refused before its password too", () => {
  const dead = link({ expiresAt: NOW - 1, passwordHash: hashSecret("hunter2") });
  assert.deepEqual(linkVerdict(dead, { capability: "viewSheet", password: "wrong" }, NOW), {
    ok: false,
    reason: "expired",
  });
  assert.deepEqual(linkVerdict(dead, { capability: "viewSheet" }, NOW), { ok: false, reason: "expired" });
});

test("expiry is exclusive at the boundary — a link is dead ON its expiry", () => {
  assert.equal(linkVerdict(link({ expiresAt: NOW }), { capability: "viewSheet" }, NOW).ok, false);
  assert.equal(linkVerdict(link({ expiresAt: NOW + 1 }), { capability: "viewSheet" }, NOW).ok, true);
});

test("a link with no expiry does not expire", () => {
  assert.equal(linkVerdict(link(), { capability: "viewSheet" }, NOW + 10_000_000_000).ok, true);
});

test("a password is required when set, and checked", () => {
  const withPassword = link({ passwordHash: hashSecret("hunter2") });
  assert.deepEqual(linkVerdict(withPassword, { capability: "viewSheet" }, NOW), {
    ok: false,
    reason: "password-required",
  });
  assert.deepEqual(linkVerdict(withPassword, { capability: "viewSheet", password: "nope" }, NOW), {
    ok: false,
    reason: "password-wrong",
  });
  assert.equal(linkVerdict(withPassword, { capability: "viewSheet", password: "hunter2" }, NOW).ok, true);
});

test("⚠ the CAPABILITY is checked even though the caller looked it up by one", () => {
  // A caller that forgets is the ordinary way one unauthenticated surface starts
  // serving another's tokens — §2.7's "exactly one capability".
  const v = linkVerdict(link(), { capability: "submitForm" }, NOW);
  assert.deepEqual(v, { ok: false, reason: "wrong-capability" });
});

test("⚠ EXPIRED and REVOKED are one message to the reader, two reasons in the verdict", () => {
  // The holder learns it is dead, which is all they can act on. Which of the two it
  // is would tell somebody probing that the link existed, and when it stopped.
  assert.equal(refusalMessage("expired"), refusalMessage("revoked"));
  assert.equal(refusalMessage("unknown"), refusalMessage("revoked"));
  // And the two the reader CAN act on are distinct.
  assert.notEqual(refusalMessage("password-required"), refusalMessage("password-wrong"));
});

test("⚠ the token is never stored — only a hash of it", () => {
  const l = link();
  assert.notEqual(l.tokenHash, "the-token");
  assert.match(l.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(secretMatches("the-token", l.tokenHash), true);
  assert.equal(secretMatches("the-tokem", l.tokenHash), false);
});

test("secretMatches survives a hash of the wrong length rather than throwing", () => {
  // `timingSafeEqual` throws on a length mismatch, and a truncated column or a
  // hand-edited row must read as "no match" rather than take the process down.
  assert.equal(secretMatches("x", "abcd"), false);
});

test("an unknown capability cannot be minted at all", () => {
  const parsed = PublishedLinkSchema.safeParse({ ...link(), capability: "deleteEverything" });
  assert.equal(parsed.success, false);
});

test("noDownload defaults to false and accessCount to zero", () => {
  const l = link();
  assert.equal(l.noDownload, false);
  assert.equal(l.accessCount, 0);
});

// ── The artifact — the serving half, decided 2026-07-31 ─────────────────────

const artifact = (over: Partial<PublishedArtifact> = {}): PublishedArtifact =>
  PublishedArtifactSchema.parse({
    linkId: "lnk_1",
    contentType: "application/pdf",
    byteLength: 1024,
    sha256: "a".repeat(64),
    renderedAt: NOW - 5000,
    ...over,
  });

test("⚠⚠ an SVG artifact cannot be minted, and SVG is the tempting one", () => {
  // `image/svg+xml` served from this origin is a script, not a picture — and it is
  // exactly what §12's emitter produces natively, so this is the mistake that would
  // be made by reaching for the sharpest output rather than by carelessness.
  assert.equal(PublishedArtifactSchema.safeParse({ ...artifact(), contentType: "image/svg+xml" }).success, false);
  assert.equal(PublishedArtifactSchema.safeParse({ ...artifact(), contentType: "text/html" }).success, false);
  // The control: the two that ARE served parse, so the assertion above is not
  // passing because every content type is refused.
  assert.equal(PublishedArtifactSchema.safeParse({ ...artifact(), contentType: "application/pdf" }).success, true);
  assert.equal(PublishedArtifactSchema.safeParse({ ...artifact(), contentType: "image/png" }).success, true);
});

test("⚠ a filename cannot inject a header — the probe an attacker would send", () => {
  // A quote closes the parameter; a CRLF ends the header and starts one of the
  // caller's choosing. This is response-splitting on the single response an
  // anonymous reader can reach.
  const nasty = safeFilename('prog".pdf\r\nSet-Cookie: a=b', "application/pdf");
  assert.ok(!nasty.includes('"'), `quote survived: ${nasty}`);
  assert.ok(!nasty.includes("\r") && !nasty.includes("\n"), `newline survived: ${nasty}`);
  // And the header built from it carries neither.
  const disposition = artifactHeaders({ noDownload: false }, artifact({ filename: 'x".pdf\r\nX-Evil: 1' }))[
    "content-disposition"
  ]!;
  assert.ok(!disposition.includes("\r\n"), disposition);
  assert.equal(disposition.split('"').length, 3, "exactly one quoted parameter");
});

test("a filename of only dots is a path, not a name", () => {
  assert.equal(safeFilename("..", "application/pdf"), "published.pdf");
  assert.equal(safeFilename("", "image/png"), "published.png");
  assert.equal(safeFilename(undefined, "image/png"), "published.png");
  // An ordinary name survives and keeps its extension exactly once.
  assert.equal(safeFilename("Tower programme", "application/pdf"), "Tower programme.pdf");
  assert.equal(safeFilename("Tower.pdf", "application/pdf"), "Tower.pdf");
});

test("⚠ the served headers deny an artifact an origin to act with", () => {
  const h = artifactHeaders({ noDownload: false }, artifact());
  // A PDF may carry JavaScript, and a PNG may be sniffed as HTML by an old browser.
  // Both are answered here rather than by trusting the allow-list alone.
  assert.equal(h["x-content-type-options"], "nosniff");
  assert.match(h["content-security-policy"]!, /sandbox/);
  // ⚠ The token is IN THE URL: a navigation out of the document would hand the
  // credential to a third party's access log.
  assert.equal(h["referrer-policy"], "no-referrer");
  // ⚠ A cached copy is a link that outlives its own revocation.
  assert.equal(h["cache-control"], "no-store");
  assert.equal(h["content-type"], "application/pdf");
});

test("§14.3's noDownload flips the disposition and claims nothing more", () => {
  assert.match(artifactHeaders({ noDownload: true }, artifact())["content-disposition"]!, /^inline;/);
  assert.match(artifactHeaders({ noDownload: false }, artifact())["content-disposition"]!, /^attachment;/);
});

test("⚠ a refusal's STATUS is an oracle too, so the dead three are one code", () => {
  // 403 on a revoked link says "this existed" to anybody counting status codes —
  // the same leak `refusalMessage` already refuses to be in words.
  assert.equal(refusalStatus("revoked"), 404);
  assert.equal(refusalStatus("expired"), 404);
  assert.equal(refusalStatus("unknown"), 404);
  assert.equal(refusalStatus("wrong-capability"), 404);
  // The two a reader can act on are the ones that differ.
  assert.equal(refusalStatus("password-required"), 401);
  assert.equal(refusalStatus("password-wrong"), 401);
});

test("an artifact larger than the cap cannot be described, let alone stored", () => {
  assert.equal(PublishedArtifactSchema.safeParse({ ...artifact(), byteLength: MAX_ARTIFACT_BYTES + 1 }).success, false);
});
