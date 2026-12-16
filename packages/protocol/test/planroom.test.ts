/**
 * Plan Room schemas — `docs/PLANROOM.md` §9 step 2.
 *
 * The questions these answer are the ones that fail quietly: does a request accept a field
 * nobody validated, does a reply refuse a field a newer server added, can a check-out
 * LOOSEN the Plan Room's lock, can anyone but the holder mark up a whole-document-locked
 * file, would a malformed Plan Room room slip out of the Plan Room's hands and into the
 * join-code path, and can a folder path climb out of the tree.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CheckoutRequestSchema,
  CreatePlanroomRequestSchema,
  CreateShareRequestSchema,
  FileNameSchema,
  FolderPathSchema,
  HUDDLE_INVITE_ROLES,
  HUDDLE_ROLES,
  JoinPlanroomRequestSchema,
  JoinPlanroomResponseSchema,
  LOCK_MODES,
  PLANROOM_ACTIONS,
  PLANROOM_INVITE_ROLES,
  PLANROOM_JOIN_REFUSALS,
  PLANROOM_MODES,
  PLANROOM_ROLES,
  PLANROOM_SCHEMA_VERSION,
  PLANROOM_STATES,
  PlanroomSummarySchema,
  StartHuddleRequestSchema,
  huddleIdOfRoom,
  isStaleCheckout,
  isWellFormedPlanroomRoom,
  isWithinFolder,
  lockModeAllowed,
  mayTakePlanroom,
  mayWriteMarkups,
  parentFolder,
  parsePlanroomShareTarget,
  planroomControlRoom,
  planroomFileRoom,
  planroomIdOfRoom,
  planroomShareTarget,
  type PlanroomAction,
} from "../src/index.ts";

const PR = "pr-abcdefghijklmnop";
const F = "f-abcdefghijkl";

test("the enumerations are exactly what the design says — literal lists, because Redline's mirror is checked against them", () => {
  assert.equal(PLANROOM_SCHEMA_VERSION, "1.0.0");
  assert.deepEqual([...PLANROOM_STATES], ["open", "deleted"]);
  assert.deepEqual([...PLANROOM_INVITE_ROLES], ["view", "markup", "manage"]);
  assert.deepEqual([...PLANROOM_ROLES], ["view", "markup", "manage", "host"]);
  assert.deepEqual([...PLANROOM_MODES], ["invite", "open"]);
  assert.deepEqual([...LOCK_MODES], ["drawing", "document"]);
  assert.deepEqual([...PLANROOM_JOIN_REFUSALS], ["bad-code", "password-required", "password-wrong", "not-invited", "deleted"]);
});

test("§64.2: the roles ARE a Huddle's — spelled out here, and held equal", () => {
  assert.deepEqual([...PLANROOM_ROLES], [...HUDDLE_ROLES]);
  assert.deepEqual([...PLANROOM_INVITE_ROLES], [...HUDDLE_INVITE_ROLES]);
});

test("⚠⚠ a Plan Room room is recognised as the Plan Room's even when MALFORMED — so it is refused, never handed to the join code", () => {
  assert.equal(planroomIdOfRoom(planroomControlRoom(PR)), PR);
  assert.equal(planroomIdOfRoom(planroomFileRoom(PR, F)), PR);
  assert.equal(isWellFormedPlanroomRoom(planroomFileRoom(PR, F)), true);
  assert.equal(isWellFormedPlanroomRoom(planroomControlRoom(PR)), true);
  /* A doc id that is not a server-minted file id: still the Plan Room's, and not well formed. */
  assert.equal(planroomIdOfRoom(`doc:${PR}/../x`), PR);
  assert.equal(isWellFormedPlanroomRoom(`doc:${PR}/../x`), false);
  assert.equal(isWellFormedPlanroomRoom(`doc:${PR}/A-201`), false);
  /* Not a Plan Room: a Huddle's room, a Sequence project, a near miss on the prefix. */
  assert.equal(planroomIdOfRoom("project:h-abcdefghijklmnop"), null);
  assert.equal(planroomIdOfRoom("project:acme-tower"), null);
  assert.equal(planroomIdOfRoom("project:pr-ABCDEFGHIJKLMNOP"), null);
  /* ⚠ and the two namespaces never claim each other's rooms */
  assert.equal(huddleIdOfRoom(planroomFileRoom(PR, F)), null);
});

test("requests are STRICT: a field the server does not know is a refusal, never silently ignored", () => {
  const ok = { title: "Tower A", identity: "ann@x" };
  assert.equal(CreatePlanroomRequestSchema.safeParse(ok).success, true);
  assert.equal(CreatePlanroomRequestSchema.safeParse({ ...ok, lockMod: "document" }).success, false);
  assert.equal(JoinPlanroomRequestSchema.safeParse({ code: "X", identity: "a", role: "host" }).success, false);
  assert.equal(CheckoutRequestSchema.safeParse({ mode: "document", force: true }).success, false);
  assert.equal(CreateShareRequestSchema.safeParse({ fileId: F, recipient: "x" }).success, false);
});

test("create defaults: invite mode, Markup for open-mode joiners, drawing lock, keep every version, 7-day stale", () => {
  const r = CreatePlanroomRequestSchema.parse({ title: "Tower A", identity: "ann@x" });
  assert.equal(r.mode, "invite");
  assert.equal(r.openRole, "markup");
  assert.equal(r.lockMode, "drawing");
  assert.equal(r.retentionDays, null);
  assert.equal(r.staleDays, 7);
  /* ⚠ Code-only must not hand out invite rights. */
  assert.equal(CreatePlanroomRequestSchema.safeParse({ title: "T", identity: "a", openRole: "manage" }).success, false);
});

test("replies are PASSTHROUGH: a field a newer server adds is kept, not a reason to refuse the reply", () => {
  const reply = {
    planroomId: PR, ticket: "t", role: "markup", verified: false, title: "T", state: "open", lockMode: "drawing",
    storedAt: { kind: "self-hosted", folder: "/srv/amed" }, somethingNew: 1,
  };
  const r = JoinPlanroomResponseSchema.safeParse(reply);
  assert.equal(r.success, true);
  assert.equal((r.data as Record<string, unknown>).somethingNew, 1);
  assert.equal(PlanroomSummarySchema.safeParse({
    planroomId: PR, title: "T", state: "open", role: "view", mode: "open", lockMode: "drawing", retentionDays: null, staleDays: 7,
    storedAt: { kind: "self-hosted", folder: "/x" }, folders: ["/"], files: [], extra: true,
  }).success, true);
});

test("⚠ §64.3: a check-out may TIGHTEN the Plan Room's lock and never loosen it", () => {
  assert.equal(lockModeAllowed("drawing", "drawing"), true);
  assert.equal(lockModeAllowed("drawing", "document"), true);
  assert.equal(lockModeAllowed("document", "document"), true);
  assert.equal(lockModeAllowed("document", "drawing"), false);
});

test("⚠⚠ markups: a drawing lock leaves them open to Markup; a whole-document lock closes them to EVERYONE but the holder, host included", () => {
  const drawing = { holder: "sam@x", mode: "drawing" as const };
  const doc = { holder: "sam@x", mode: "document" as const };
  assert.equal(mayWriteMarkups("markup", "ann@x", null), true);
  assert.equal(mayWriteMarkups("view", "ann@x", null), false);
  assert.equal(mayWriteMarkups("markup", "ann@x", drawing), true);
  assert.equal(mayWriteMarkups("markup", "ann@x", doc), false);
  assert.equal(mayWriteMarkups("host", "ann@x", doc), false);
  assert.equal(mayWriteMarkups("markup", "sam@x", doc), true);
  /* A View member holding nothing never writes, whatever the lock. */
  assert.equal(mayWriteMarkups("view", "sam@x", doc), false);
});

test("the actions table: Markup checks out, Manage shapes the tree, only the host breaks a lock or deletes", () => {
  const least = (a: PlanroomAction) => PLANROOM_ACTIONS[a];
  assert.equal(least("checkOut"), "markup");
  assert.equal(least("addFile"), "manage");
  assert.equal(least("share"), "manage");
  assert.equal(least("breakCheckOut"), "host");
  assert.equal(least("delete"), "host");
  assert.equal(least("settings"), "host");
  assert.equal(least("grantManage"), "host");
  assert.equal(mayTakePlanroom("markup", "checkOut"), true);
  assert.equal(mayTakePlanroom("view", "checkOut"), false);
  assert.equal(mayTakePlanroom("manage", "breakCheckOut"), false);
  assert.equal(mayTakePlanroom("host", "breakCheckOut"), true);
});

test("folder paths: the root and plain segments pass; anything that could climb, hide or double up is refused", () => {
  for (const ok of ["/", "/A", "/Architectural/Level 2", "/A/B/C"]) assert.equal(FolderPathSchema.safeParse(ok).success, true, ok);
  for (const bad of ["", "A", "/A/", "//A", "/A//B", "/..", "/A/../B", "/.", "/A\\B", "/ A", "/A ", "/A\u0000B", "/A\nB", `/${"x".repeat(101)}`, `/${Array(17).fill("a").join("/")}`]) {
    assert.equal(FolderPathSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  for (const bad of ["", "..", ".", "a/b", "a\\b", " a", "a\u0007"]) assert.equal(FileNameSchema.safeParse(bad).success, false, JSON.stringify(bad));
  assert.equal(FileNameSchema.safeParse("A-201 Level 2.pdf").success, true);
});

test("parent and containment are by whole SEGMENTS — /A does not contain /AB", () => {
  assert.equal(parentFolder("/"), null);
  assert.equal(parentFolder("/A"), "/");
  assert.equal(parentFolder("/A/B"), "/A");
  assert.equal(isWithinFolder("/A/B", "/A"), true);
  assert.equal(isWithinFolder("/A", "/A"), true);
  assert.equal(isWithinFolder("/AB", "/A"), false);
  assert.equal(isWithinFolder("/AB", "/"), true);
});

test("a stale check-out is breakable at exactly its boundary — and staleness is only ever a REPORT", () => {
  const since = 1_000_000;
  const day = 86_400_000;
  assert.equal(isStaleCheckout(since, 7, since + 7 * day - 1), false);
  assert.equal(isStaleCheckout(since, 7, since + 7 * day), true);
});

test("a share target names ONE version of ONE file, and nothing else parses as one", () => {
  const t = planroomShareTarget(PR, F, 3);
  assert.deepEqual(parsePlanroomShareTarget(t), { planroomId: PR, fileId: F, version: 3 });
  for (const bad of [`planroom:${PR}/${F}@0`, `planroom:${PR}/${F}`, `planroom:${PR}/../${F}@1`, `huddle:h-abcdefghijklmnop/round-1/x.pdf`, `planroom:${PR}/${F}@1/x`]) {
    assert.equal(parsePlanroomShareTarget(bad), null, bad);
  }
});

test("starting a Huddle lists each file version once, and at least one", () => {
  assert.equal(StartHuddleRequestSchema.safeParse({ title: "L2", files: [] }).success, false);
  assert.equal(StartHuddleRequestSchema.safeParse({ title: "L2", files: [{ fileId: F }, { fileId: F }] }).success, false);
  assert.equal(StartHuddleRequestSchema.safeParse({ title: "L2", files: [{ fileId: F, version: 1 }, { fileId: F, version: 2 }] }).success, true);
});
