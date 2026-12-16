/**
 * Huddle schemas — `docs/HUDDLE.md` §A11 step 1.
 *
 * ⚠ The questions these answer are the ones that fail quietly: can a code-only joiner
 * be handed invite rights, can a Manage attendee finish, can anybody write while a
 * Huddle is finishing, does a schema accept a field nobody validated, and would a Huddle
 * id collide with a Sequence project id in the room slot they share.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreateHuddleRequestSchema,
  CreateHuddleResponseSchema,
  DEFAULT_RETENTION_DAYS,
  DOCUMENT_STATUSES,
  HUDDLE_ACTIONS,
  HUDDLE_ERROR_CODES,
  HUDDLE_INVITE_ROLES,
  HUDDLE_ROLES,
  HUDDLE_SCHEMA_VERSION,
  HUDDLE_STATES,
  HuddleStateFrameSchema,
  JoinHuddleRequestSchema,
  JoinHuddleResponseSchema,
  JoinRefusalSchema,
  RoomStateFrameSchema,
  huddleRoleToManageRole,
  isHuddleId,
  mayMarkUp,
  mayTake,
  serverRole,
  type HuddleAction,
} from "../src/index.ts";

const HID = "h-abcdefghijklmnop";

test("the four enumerations are exactly what the owner decided (2026-09-23)", () => {
  /* ⚠ Asserted as literal lists, because these are what Redline's mirror is checked
     against. A value added here silently is a value Redline cannot render. */
  assert.deepEqual([...HUDDLE_STATES], ["open", "finishing", "finished", "purged"]);
  assert.deepEqual([...HUDDLE_INVITE_ROLES], ["view", "markup", "manage"]);
  assert.deepEqual([...HUDDLE_ROLES], ["view", "markup", "manage", "host"]);
  assert.deepEqual([...DOCUMENT_STATUSES], ["open", "locked", "removed"]);
  assert.equal(DEFAULT_RETENTION_DAYS, 30);
  assert.match(HUDDLE_SCHEMA_VERSION, /^\d+\.\d+\.\d+$/);
});

test("⚠⚠ a Huddle id cannot collide with a Sequence project id in the shared slot", () => {
  assert.equal(isHuddleId(HID), true, "the control");
  /* Sequence's project ids live in the same `project:<id>` slot. The `h-` prefix is the
     whole separation, so an id without it — or a Plan Room's `pr-` — must not pass. */
  for (const bad of ["abcdefghijklmnop", "pr-abcdefghijklmnop", "h-ABCDEFGHIJKLMNOP", "h-abc", "h-abcdefghijklmnop1", "h-abcdefghijklmno0"]) {
    assert.equal(isHuddleId(bad), false, `${bad} passed as a Huddle id`);
  }
});

test("⚠⚠ roles map onto the permission model with NO change to the wire's four roles", () => {
  assert.equal(huddleRoleToManageRole("view"), "viewer");
  assert.equal(huddleRoleToManageRole("markup"), "editor");
  assert.equal(huddleRoleToManageRole("manage"), "admin");
  assert.equal(huddleRoleToManageRole("host"), "owner");
  /* ⚠ The point of choosing `admin` for Manage: coupling (5)'s existing down-mapping
     turns it into a plain wire `editor`. If this stops holding, Manage needs a fifth
     wire role and every client's handshake changes. */
  assert.equal(serverRole(huddleRoleToManageRole("manage")), "editor");
  assert.equal(serverRole(huddleRoleToManageRole("view")), "viewer");
});

test("⚠⚠ the six host-only actions stay host-only — Manage can do everything else", () => {
  /* ⚠ `requireVerification` joined 2026-09-23: turning it OFF re-opens every invitee's
     role to anyone who types their address, so it is not Manage's to switch. */
  const hostOnly: HuddleAction[] = ["finish", "reopen", "delete", "setRetention", "grantManage", "requireVerification"];
  for (const a of hostOnly) {
    assert.equal(mayTake("host", a), true, `the host cannot ${a}`);
    assert.equal(mayTake("manage", a), false, `⚠ Manage can ${a} — §A3.4 reserves it for the host`);
  }
  /* The converse, so the table cannot pass by refusing Manage everything. */
  const manageable = (Object.keys(HUDDLE_ACTIONS) as HuddleAction[]).filter((a) => !hostOnly.includes(a));
  assert.ok(manageable.length >= 5, `only ${manageable.length} Manage actions — the table has lost rows`);
  for (const a of manageable) assert.equal(mayTake("manage", a), true, `Manage cannot ${a}`);
  for (const a of Object.keys(HUDDLE_ACTIONS) as HuddleAction[]) {
    assert.equal(mayTake("markup", a), false, `⚠ a Markup attendee can ${a}`);
    assert.equal(mayTake("view", a), false, `⚠ a View attendee can ${a}`);
  }
});

test("⚠⚠⚠ writing needs ALL three gates — role, document status AND Huddle state", () => {
  assert.equal(mayMarkUp("markup", "open", "open"), true, "the control");
  /* Every one of these is a way to write into an archive or a closed document. */
  assert.equal(mayMarkUp("host", "open", "finishing"), false, "⚠ the host wrote while FINISHING — the freeze is the point");
  assert.equal(mayMarkUp("host", "open", "finished"), false);
  assert.equal(mayMarkUp("manage", "locked", "open"), false, "⚠ Manage wrote into a LOCKED document");
  assert.equal(mayMarkUp("host", "removed", "open"), false);
  assert.equal(mayMarkUp("view", "open", "open"), false, "⚠ a View attendee wrote");
});

test("⚠⚠ a code-only joiner can never be handed Manage", () => {
  const ok = CreateHuddleRequestSchema.parse({ title: "Level 3 review", identity: "ann@x" });
  assert.equal(ok.openRole, "markup", "the default open-mode role");
  assert.equal(ok.mode, "invite", "the default mode");
  assert.equal(ok.retentionDays, DEFAULT_RETENTION_DAYS);
  /* Manage includes invite rights. Handing it to anyone who holds the code would let a
     code-holder invite others into a Huddle they were never invited to. */
  assert.throws(() => CreateHuddleRequestSchema.parse({ title: "t", identity: "a", openRole: "manage" }));
  assert.throws(() => CreateHuddleRequestSchema.parse({ title: "t", identity: "a", openRole: "host" }));
});

test("retention: a positive day count, or null for keep-until-deleted — and nothing silly", () => {
  const keep = CreateHuddleRequestSchema.parse({ title: "t", identity: "a", retentionDays: null });
  assert.equal(keep.retentionDays, null);
  for (const bad of [0, -1, 1.5, 100_000]) {
    assert.throws(() => CreateHuddleRequestSchema.parse({ title: "t", identity: "a", retentionDays: bad }), `${bad} was accepted`);
  }
});

test("⚠⚠ every object schema is STRICT — an unvalidated field is refused, not carried", () => {
  /* ⚠ The strictness itself is asserted, because without it every other assertion here
     passes against a schema that has quietly started accepting anything — which is how
     coupling (8)'s drift test would have gone blind. */
  const extra = { surprise: 1 };
  assert.throws(() => CreateHuddleRequestSchema.parse({ title: "t", identity: "a", ...extra }));
  assert.throws(() => JoinHuddleRequestSchema.parse({ code: "c", identity: "a", ...extra }));
  assert.throws(() => JoinRefusalSchema.parse({ reason: "bad-code", ...extra }));
  assert.throws(() => RoomStateFrameSchema.parse({ t: "roomState", readOnly: false, ...extra }));
  assert.throws(() =>
    CreateHuddleResponseSchema.parse({ huddleId: HID, code: "c", hostKey: "k", state: "open", round: 1, ...extra }),
  );
});

test("⚠ a join refusal never says whether the Huddle exists", () => {
  /* `bad-code` covers "no such Huddle" too. There is deliberately no `not-found`. */
  assert.throws(() => JoinRefusalSchema.parse({ reason: "not-found" }));
  assert.equal(JoinRefusalSchema.parse({ reason: "bad-code" }).reason, "bad-code");
});

test("the join response and the huddleState frame round-trip a realistic Huddle", () => {
  const doc = { docId: "a-101", name: "A-101 Floor Plan.pdf", status: "open", position: 0, pdfHash: "a".repeat(64), bytes: 1_200_000, pages: 1 };
  const join = JoinHuddleResponseSchema.parse({
    huddleId: HID, ticket: "t", role: "markup", verified: false, title: "Level 3 review", state: "open", round: 1, documents: [doc],
  });
  assert.equal(join.documents[0]!.docId, "a-101");
  const frame = HuddleStateFrameSchema.parse({
    t: "huddleState", huddleId: HID, title: "Level 3 review", state: "finished", round: 2, role: "host", mode: "invite",
    documents: [{ docId: "a-101", name: "A-101", status: "locked", position: 0 }],
    attendees: [{ name: "ann@x", role: "host", verified: false }],
    purgeAt: 1_800_000_000_000,
  });
  assert.equal(frame.round, 2);
  /* A document hash that is not sha256 hex is refused — Redline compares it to a local file. */
  assert.throws(() => JoinHuddleResponseSchema.parse({ ...join, documents: [{ ...doc, pdfHash: "abc" }] }));
});

test("⚠ every Huddle error code is IN the envelope — a code the server sends but cannot name is refused by its own schema", async () => {
  /* Step 1 asserted these did not collide with the envelope's set. Step 4 ADDED them to
     it, so the check that matters now is the other direction: `ErrorCodeSchema` is a
     z.enum, and a server that emitted a code missing from it would fail its own frame. */
  const { ERROR_CODES } = await import("../src/messages.ts");
  assert.equal(new Set(HUDDLE_ERROR_CODES).size, HUDDLE_ERROR_CODES.length);
  const envelope = new Set<string>(ERROR_CODES);
  assert.ok(envelope.size >= 7, `the envelope's error codes did not load (${envelope.size}) — this check would pass over nothing`);
  for (const c of HUDDLE_ERROR_CODES) assert.equal(envelope.has(c), true, `${c} is not in messages.ts's ERROR_CODES`);
});

test("PresenterAtRequestSchema and HuddleStateFrameSchema accept optional viewport and reject invalid zoom", async () => {
  const { PresenterAtRequestSchema, HuddleStateFrameSchema } = await import("../src/huddle.ts");
  assert.equal(PresenterAtRequestSchema.safeParse({ docId: "a-101", page: 2 }).success, true);
  assert.equal(
    PresenterAtRequestSchema.safeParse({
      docId: "a-101",
      page: 2,
      viewport: { zoom: 2.5, x: 120, y: 340, fit: "custom" },
    }).success,
    true,
  );
  assert.equal(
    PresenterAtRequestSchema.safeParse({ docId: "a-101", page: 2, viewport: { zoom: 0 } }).success,
    false,
  );
  assert.equal(
    PresenterAtRequestSchema.safeParse({ docId: "a-101", page: 2, viewport: { zoom: 100 } }).success,
    false,
  );
  assert.equal(
    PresenterAtRequestSchema.safeParse({ docId: "a-101", page: 2, viewport: { zoom: Number.NaN } }).success,
    false,
  );
  assert.equal(
    HuddleStateFrameSchema.safeParse({
      t: "huddleState",
      huddleId: "h-aaaaaaaaaaaaaaaa",
      title: "T",
      state: "open",
      round: 1,
      role: "host",
      mode: "open",
      documents: [],
      attendees: [],
      presenter: {
        name: "ann@x.example",
        docId: "a-101",
        page: 2,
        viewport: { zoom: 2.5, x: 120, y: 340, fit: "custom" },
        followers: 1,
      },
    }).success,
    true,
  );
});
