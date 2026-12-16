/**
 * Plan Room tickets — `docs/PLANROOM.md` §3.2. Direct, without a socket.
 *
 * ⚠⚠ The property: a Plan Room ticket and a Huddle ticket come from ONE secret file, and
 * must never open each other's doors. Two layers hold that — a key DERIVED for Plan Rooms,
 * and the `kind` tag — and each is tested alone here, so neither can quietly become the
 * only one. (The e2e gate proves the pair; with only the tag, it stays green.)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { checkPlanroomTicket, holderLine } from "../src/planrooms.ts";
import { checkHuddleTicket } from "../src/huddles.ts";

const SECRET = "s".repeat(64);
const NOW = 1_800_000_000_000;
const claims = { kind: "planroom", v: 1, planroomId: "pr-aaaaaaaaaaaaaaaa", identity: "ann@x", role: "host", exp: NOW + 60_000 };

const signWith = (key: string, body: object) => {
  const b = Buffer.from(JSON.stringify(body), "utf8");
  return `${b.toString("base64url")}.${createHmac("sha256", key).update(b).digest().toString("base64url")}`;
};
const derived = createHmac("sha256", SECRET).update("planroom-ticket-key/v1").digest("hex");

test("the control: a ticket signed with the Plan Room key, tagged planroom, in date, is accepted", () => {
  const r = checkPlanroomTicket(SECRET, signWith(derived, claims), NOW);
  assert.equal(r.ok, true);
});

test("⚠⚠ a body signed with the RAW secret — Huddle's key — is refused even when it says kind: planroom", () => {
  const r = checkPlanroomTicket(SECRET, signWith(SECRET, claims), NOW);
  assert.equal(r.ok, false, "⚠⚠ the Plan Room accepted a signature made with Huddle's key: only the tag stood between them");
});

test("⚠ a correctly signed body with the WRONG tag is refused — the second layer, alone", () => {
  const r = checkPlanroomTicket(SECRET, signWith(derived, { ...claims, kind: "huddle" }), NOW);
  assert.deepEqual(r, { ok: false, reason: "not a Plan Room ticket" });
});

test("and the reverse: Huddle's checker refuses a Plan Room ticket", () => {
  const r = checkHuddleTicket(SECRET, signWith(derived, claims), NOW);
  assert.equal(r.ok, false);
});

test("an expired ticket is refused at its boundary; a tampered one always", () => {
  assert.equal(checkPlanroomTicket(SECRET, signWith(derived, { ...claims, exp: NOW }), NOW).ok, false);
  const t = signWith(derived, claims);
  const tampered = Buffer.from(JSON.stringify({ ...claims, role: "host", identity: "eve@x" })).toString("base64url") + t.slice(t.indexOf("."));
  assert.equal(checkPlanroomTicket(SECRET, tampered, NOW).ok, false);
});

test("§64.3: the holder line names the holder, the day, and the lock", () => {
  assert.equal(holderLine({ holder: "sam@x", since: Date.UTC(2026, 8, 20, 15), mode: "document" }), "Checked out by sam@x since 2026-09-20 (whole-document lock)");
  assert.equal(holderLine({ holder: "sam@x", since: Date.UTC(2026, 8, 20), mode: "drawing" }), "Checked out by sam@x since 2026-09-20 (drawing lock)");
});
