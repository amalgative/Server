/**
 * The VENDORED-SCHEMA couplings, checked rather than merely warned about.
 *
 * There are **ten** couplings across this family, and until 2026-07-31 exactly one
 * of them — §13.1's comments — was guarded by anything an editor could not silently
 * break. The others were guarded by **comments asking the next person to be
 * careful**, which is not a guard. `comment.test.ts` carries the original and its
 * own drift check stays there beside the schema it belongs to; this file copies the
 * technique onto the rest of the ones that live in this repo.
 *
 * ⚠ **This header said EIGHT, and cited `../../../../CLAUDE.md` for the number.**
 * The ninth — §18.3's schedule status, `amalgative_manage` → `amalgative_build` —
 * landed 2026-08-04. The citation is dropped rather than corrected: that file is at
 * the workspace root, in no repo, and **a session run anywhere else cannot see it**,
 * so a count sourced from it cannot be checked from here and goes stale unnoticed.
 * ⚠ `CLAUDE.md` itself still says eight and is owed the correction; it could not be
 * edited from the container this was found in, which is the same reason it was
 * wrong.
 *
 * ⚠⚠ **The tenth is DRAFT, and `draft.ts`'s own header called itself "the EIGHTH"** —
 * a number this file had already given to Build's `quantityLink`. Two couplings
 * shared it from the day Draft landed, which is what a count kept in prose in three
 * repos does. Corrected there, and the number now has a test attached to it rather
 * than only a sentence.
 *
 * ## ⚠ What these can and cannot check
 *
 * They read the sibling checkout as TEXT and compare literals. That is deliberately
 * modest: importing Manage's modules would mean resolving its dependency tree from
 * this repo's `node_modules`, which is the class of arrangement `../../../../CLAUDE.md`
 * already records going wrong three separate ways. **A literal comparison catches the
 * failure these couplings actually have** — somebody edits one side of a duplicated
 * key, list or version and nothing anywhere notices.
 *
 * ⚠ **Every one SKIPS when the sibling checkout is absent**, so CI and a bare clone
 * stay green. The drift happens on a developer's machine, where both repos are
 * present, which is exactly where these run.
 *
 * ⚠⚠ **That last sentence is the optimistic reading, and it was measured on
 * 2026-08-05.** A fresh container had `amalgative_manage` but no `amalgative_editor`,
 * and the suite reported **1 skipped** — coupling (1), the editor's markups, passing
 * by not running. Cloning the editor took it to **0 skipped** and (1) passed for
 * real. **A skipping drift test is green in precisely the case it exists to catch**,
 * and nothing in the output distinguishes the two.
 *
 * ⚠ **This repo has no CI workflows at all**, so these run nowhere automatic —
 * whether they execute is luck of directory layout. `amalgative_manage` hit the same
 * thing and answered it with a job that **asserts the skip count is zero** and fails
 * if fewer tests are found than expected (a glob that stops matching is the other way
 * to go blind). ⚠ The equivalent here is **owed, not built**: it wants the same
 * skip-count assertion rather than a job that merely runs the suite.
 * ⚠ **Both of those are now PAID** — `.github/workflows/couplings.yml`, landed
 * 2026-08-05, does exactly that. The paragraph above is kept because its reasoning is
 * still the reason the job is shaped the way it is; only the "owed" is spent.
 *
 * ⚠⚠ **A drift test must encode the coupling's DIRECTION and its deliberate
 * asymmetries, not just "these two are equal".** Two here are not equality checks and
 * would be wrong as one: the envelope (4) runs from this repo OUT to Manage, and the
 * history kinds (6) are a deliberate SUPERSET on Manage's side. Copying an equality
 * assertion onto either would have produced a test that fails on correct code.
 *
 * ⚠⚠ **AND A VERSION STAMP IS THE WEAKEST CHECK THERE IS, which coupling (10) was
 * built to say out loud.** Draft's `ref` was rejected by a `.strict()` schema for a
 * whole session while `DRAFT_SCHEMA_VERSION` read `1.2.0` on BOTH sides — the field
 * moved and the stamp did not, because bumping it is a hand-discipline and the drift
 * is exactly the failure of that discipline. A guard modelled on (2) and (4), which
 * compare version literals, **would have been green on it the entire time**. So (10)
 * compares the two FIELD SETS and checks the stamp last, as a tidiness assertion
 * rather than as the gate.
 *
 * Not covered here, each for a stated reason:
 * - **(3) Build's elements** — deliberately not vendored yet (`amalgative_build`
 *   `plan.md` §7.4). There is nothing to drift from.
 * - **(7) comments** — has its own, in `comment.test.ts`, the original of this idea.
 * - **(8) Build's quantity link** — joins two PRODUCTS and never touches this repo,
 *   so its drift test belongs in Manage. ⚠ **It is BUILT** — this line read "Still
 *   owed" until 2026-08-05, long after `amalgative_manage`'s
 *   `src/model/quantityLink.drift.test.ts` existed and passed. A note recording
 *   what another repo owes goes stale the moment that repo pays, and nothing tells
 *   you; the same trap `amalgative_manage`'s `HANDOFF.md` records against itself.
 * - **(9) Manage's SCHEDULE STATUS** (§18.3's phase colouring, `amalgative_manage`
 *   → `amalgative_build`, landed 2026-08-04) — joins the same two products and
 *   likewise never touches this repo, so its guard lives in Manage as
 *   `scheduleStatus.drift.test.ts`. ⚠⚠ Worth knowing even though it is not ours:
 *   **`amalgative_build` cannot host a mirror of it** — no Node types in its app
 *   tsconfig, and Vite's `?raw` cannot reach outside the project root — so that one
 *   test is the *only* guard in **either** direction, and a change made in Build's
 *   vendored copy is invisible to every test in Build.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { siblingPath } from "./siblingRepo.ts";

import { SCHEMA_VERSION } from "../src/markup.ts";
import { SHEET_SCHEMA_VERSION } from "../src/sheet.ts";
import { ClientMsgSchema, ERROR_CODES, PROTOCOL_VERSION, ServerMsgSchema } from "../src/messages.ts";
import { MANAGE_ROLES, SCOPES } from "../src/permissionModel.ts";
import { HistoryKindSchema } from "../src/history.ts";
import {
  DRAFT_SCHEMA_VERSION,
  DRAFT_TAG_PATTERN,
  DRAFT_TRUNK,
  DraftBranchSchema,
  DraftDeltaSchema,
  DraftLogEntrySchema,
  DraftTableRecordSchema,
} from "../src/draft.ts";
import {
  DOCUMENT_STATUSES,
  HUDDLE_ACTIONS,
  HUDDLE_ERROR_CODES,
  HUDDLE_INVITE_ROLES,
  HUDDLE_MODES,
  HUDDLE_ROLES,
  HUDDLE_SCHEMA_VERSION,
  HUDDLE_STATES,
} from "../src/huddle.ts";
import {
  LOCK_MODES,
  PLANROOM_ACTIONS,
  PLANROOM_INVITE_ROLES,
  PLANROOM_JOIN_REFUSALS,
  PLANROOM_MODES,
  PLANROOM_ROLES,
  PLANROOM_SCHEMA_VERSION,
  PLANROOM_STATES,
} from "../src/planroom.ts";
import { DRAFT_SPACE_INVITE_ROLES, DRAFT_SPACE_MODES, DRAFT_SPACE_ROLES } from "../src/draftSpaces.ts";
import { CHAT_BODY_MAX, ChatMessageSchema } from "../src/chat.ts";


/**
 * ⚠⚠ **The sibling lookup lives in `siblingRepo.ts` and is SHARED.** It used to be a
 * one-liner here and a second, separate one in `comment.test.ts`; teaching only this
 * copy about directory naming left that one skipping silently. Read the helper's
 * header before changing how a sibling is found.
 */
const sibling = siblingPath;

/**
 * Read a file from a sibling repo, or `null` when that checkout is not present.
 *
 * ⚠ Returns `null` rather than throwing so each test can `t.skip` with the path it
 * looked for. A skip that does not say where it looked is a skip nobody ever fixes.
 */
function readSibling(relative: string): string | null {
  try {
    return readFileSync(sibling(relative), "utf8");
  } catch {
    return null;
  }
}

/** Source with all whitespace removed, so a list can be matched across line breaks. */
const squash = (s: string) => s.replace(/\s+/g, "");

// ---------------------------------------------------------------------------
// (1) The editor's MARKUPS → `markup.ts`
// ---------------------------------------------------------------------------

/**
 * ⚠⚠ **THE REPO NAMES BELOW WERE RENAMED, AND EVERY GATE THAT NAMED THE OLD ONE WENT
 * DARK — SILENTLY — UNTIL 2026-09-19.** `amalgative_editor` is now `amalgative_redline`
 * and `amalgative_manage` is now `amalgative_sequence` (measured: `git ls-remote` on the
 * old and new names returns the SAME HEAD, so the old URLs are GitHub rename redirects).
 * `siblingRepo.ts` folds case, spaces and dashes — which is the right rule and does not
 * help here, because a rename is not a punctuation difference.
 *
 * ⚠⚠⚠ **SIX OF THE EIGHT COUPLINGS WERE UNWATCHED**, including (1) — the markup schema
 * this whole wire format rests on — and (7), which this repo's own docs describe as "the
 * first coupling with a REAL DRIFT TEST". A skipping drift test is GREEN. The suite
 * reported 408 passing while six couplings were never compared.
 * ▶ `siblingReposResolve.test.ts` now fails instead of skipping, so the next rename is
 * loud. Name repos here as GitHub names them TODAY; do not add an alias table —
 * `siblingRepo.ts`'s header explains why, and it is right.
 */
const EDITOR_MARKUP = "amalgative_redline/src/engine/scene/markup.ts";

/**
 * ⚠ **Only the DISTINCTIVE field names are pinned.** `id`, `type` and `page` are
 * invariants of this schema too, but they appear in any TypeScript file about
 * anything, so finding them would be evidence of nothing. The style and meta fields
 * are specific enough that their presence means what it looks like it means.
 *
 * ⚠ This checks the editor still SPELLS them, not that it still means them — the
 * limit of a textual check, and the failure it catches (a rename on one side) is the
 * one these couplings actually suffer.
 */
const MARKUP_INVARIANTS = [
  "layerId",
  "strokeColor",
  "strokeWidth",
  "strokeOpacity",
  "fillColor",
  "fillOpacity",
  "lineStyle",
  "createdAt",
  "subject",
];

test("⚠ (1) the editor still spells every markup invariant this schema validates", (t) => {
  const src = readSibling(EDITOR_MARKUP);
  if (src === null) return t.skip(`editor checkout not present at ${sibling(EDITOR_MARKUP)}`);
  for (const field of MARKUP_INVARIANTS) {
    assert.ok(
      new RegExp(`\\b${field}\\b`).test(src),
      `the editor no longer spells \`${field}\`, which this repo validates as an invariant`,
    );
  }
});

// ---------------------------------------------------------------------------
// (2) Manage's SHEET OPS → `sheet.ts`
// ---------------------------------------------------------------------------

const MANAGE_WIRE = "amalgative_sequence/src/model/wire.ts";

test("⚠⚠ (2) `entityKey` and the sheet version have not drifted from Manage's copy", (t) => {
  const src = readSibling(MANAGE_WIRE);
  if (src === null) return t.skip(`Manage checkout not present at ${sibling(MANAGE_WIRE)}`);

  // ⚠ The cell key is duplicated byte-for-byte across the seam. Diverge and the same
  // cell is two LWW entities on the two sides, so a write that should have raced
  // applies twice — `../../../../CLAUDE.md`'s warning at coupling (2).
  assert.ok(
    src.includes("`${op.rowId}:${op.columnId}`"),
    "Manage no longer spells the cell entity key `${op.rowId}:${op.columnId}`",
  );
  // ⚠ Wire 1.1.0's calendar key, the same hazard: diverge and one person's calendar is two
  // entities, so a later write on one side fails to replace the earlier one on the other.
  assert.ok(
    src.includes("`resourceCalendar:${op.resourceId}`"),
    "Sequence no longer spells the calendar entity key `resourceCalendar:${op.resourceId}`",
  );
  // ⚠ Wire 1.2.0's recurrence key, the same hazard: diverge and one task's pattern is two
  // entities, so a stopped pattern on one side keeps repeating on the other.
  assert.ok(
    src.includes("`recurrence:${op.rowId}`"),
    "Sequence no longer spells the recurrence entity key `recurrence:${op.rowId}`",
  );
  // ⚠ Wire 1.3.0's column key, the same hazard: diverge and one column is two entities, so a
  // delete on one side leaves the column alive on the other and an older add beats the delete.
  assert.ok(
    src.includes("`column:${op.columnId}`"),
    "Sequence no longer spells the column entity key `column:${op.columnId}`",
  );
  // ⚠ Wire 1.4.0's scenario key, per PART, the same hazard: diverge and one part is two entities,
  // so an unshare on one side leaves the scenario shared on the other and an older share beats it.
  assert.ok(
    src.includes("`scenario:${op.scenarioId}:${op.part}`"),
    "Sequence no longer spells the scenario entity key `scenario:${op.scenarioId}:${op.part}`",
  );
  assert.ok(
    src.includes(`WIRE_SCHEMA_VERSION = "${SHEET_SCHEMA_VERSION}"`),
    `Manage's WIRE_SCHEMA_VERSION no longer matches this repo's SHEET_SCHEMA_VERSION (${SHEET_SCHEMA_VERSION})`,
  );
});

// ---------------------------------------------------------------------------
// (4) The wire ENVELOPE → Manage. ⚠ This one points OUT of this repo.
// ---------------------------------------------------------------------------

const MANAGE_PROTOCOL = "amalgative_sequence/src/sync/protocol.ts";

/**
 * ⚠⚠ **The only coupling here where THIS repo is the author.** `messages.ts` owns the
 * envelope because it is the editor's shipping protocol and Manage is its second
 * consumer, so a change starts here and arrives there. The assertion is therefore
 * "Manage has kept up", and a failure is a job in Manage — the opposite of (1), (2)
 * and (5), where a failure is a decision that should have started in the other repo.
 */
test("⚠⚠ (4) Manage's mirrored envelope still matches this repo's, which OWNS it", (t) => {
  const src = readSibling(MANAGE_PROTOCOL);
  if (src === null) return t.skip(`Manage checkout not present at ${sibling(MANAGE_PROTOCOL)}`);

  assert.ok(
    src.includes(`PROTOCOL_VERSION = ${PROTOCOL_VERSION}`),
    `Manage's PROTOCOL_VERSION no longer matches this repo's ${PROTOCOL_VERSION}`,
  );
  /**
   * ⚠⚠ **The handshake gate is the EDITOR's MARKUP version, and that is the trap.**
   * `schemaCompatible()` compares a client's `schemaVersion` against `markup.ts`'s
   * `SCHEMA_VERSION`, so a Manage client has to send the markup schema's version —
   * and bumping that major locks every Manage client out of a server having changed
   * nothing Manage uses. It is `[OPEN]` on `../../../../FAMILY_LOG.md`'s pending
   * table. **Until it is fixed, this assertion is what makes the bump loud**: change
   * `SCHEMA_VERSION` and this fails, naming the client it would have shut out.
   */
  assert.ok(
    src.includes(`HANDSHAKE_SCHEMA_VERSION = "${SCHEMA_VERSION}"`),
    `Manage's HANDSHAKE_SCHEMA_VERSION no longer matches markup's SCHEMA_VERSION (${SCHEMA_VERSION}) — ` +
      "every Manage client would be refused at the handshake with `schema_mismatch`",
  );
});

/**
 * ⚠⚠ **(4b) — the envelope's OTHER consumer.** (4) above checks only Sequence's mirror;
 * Redline's collaboration client mirrors the same envelope in `src/ipc/collabProtocol.ts`
 * and was checked only from Redline's side (`collabProtocolDrift.test.ts`, which reads
 * this repo at `origin/main`). `docs/HUDDLE.md` §A10.1 asked for this direction too:
 * the Huddle frames are about to land in that mirror, and a frame name Redline claims
 * that this repo does not send is a handler for nothing.
 *
 * Same direction as (4): this repo OWNS the envelope, so a failure is a job in Redline.
 */
const REDLINE_PROTOCOL = "amalgative_redline/src/ipc/collabProtocol.ts";

test("⚠⚠ (4b) Redline's mirrored envelope: same PROTOCOL_VERSION, and every frame it names exists here", (t) => {
  const src = readSibling(REDLINE_PROTOCOL);
  if (src === null) return t.skip(`Redline checkout not present at ${sibling(REDLINE_PROTOCOL)}`);

  assert.ok(
    src.includes(`PROTOCOL_VERSION = ${PROTOCOL_VERSION};`),
    `Redline's PROTOCOL_VERSION no longer matches this repo's ${PROTOCOL_VERSION} — every Redline client is refused at hello`,
  );
  const known = new Set<string>([
    ...ClientMsgSchema.options.map((o) => o.shape.t.value as string),
    ...ServerMsgSchema.options.map((o) => o.shape.t.value as string),
  ]);
  const claimed = [...src.matchAll(/\bt:\s*z\.literal\("([A-Za-z]+)"\)/g)].map((m) => m[1]!);
  assert.ok(claimed.length >= 8, `found only ${claimed.length} frame literals in Redline's mirror — the pattern has gone blind`);
  const strays = [...new Set(claimed)].filter((f) => !known.has(f));
  assert.deepEqual(strays, [], `Redline's mirror names frames this repo never sends or accepts: ${strays.join(", ")}`);

  /* Its fallback list of terminal codes must name codes that exist — that file records
     carrying two (`forbidden`, `room_closed`) that nobody ever sent. */
  const fatal = /FATAL_ERROR_CODES\s*=\s*\[([^\]]*)\]/.exec(src);
  assert.ok(fatal, "Redline's FATAL_ERROR_CODES was not found — the pattern has gone blind");
  const codes = [...fatal[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  const unknownCodes = codes.filter((c) => !(ERROR_CODES as readonly string[]).includes(c));
  assert.deepEqual(unknownCodes, [], `Redline treats codes as fatal that this repo never sends: ${unknownCodes.join(", ")}`);
});

// ---------------------------------------------------------------------------
// (5) Manage's PERMISSION MODEL → `permissionModel.ts`
// ---------------------------------------------------------------------------

const MANAGE_PERMISSIONS = "amalgative_sequence/src/model/permissions.ts";

test("⚠⚠ (5) the roles and scopes have not drifted, ORDER included", (t) => {
  const src = readSibling(MANAGE_PERMISSIONS);
  if (src === null) return t.skip(`Manage checkout not present at ${sibling(MANAGE_PERMISSIONS)}`);
  const flat = squash(src);

  /**
   * ⚠⚠ **The ORDER is the decision, not the membership.** Manage's list is ordered
   * most privileged first and `leastPrivileged` reads that order to settle a tie
   * between two assignments of the same kind — §21, and `effectiveRole` is duplicated
   * on both sides of this seam. Reordering the list on one side silently changes who
   * wins a tie there and nowhere else, which is a permission decision made by a
   * diff nobody reviewed as one.
   */
  assert.ok(
    flat.includes(squash(MANAGE_ROLES.map((r) => `"${r}"`).join(", "))),
    `Manage's role list no longer matches this repo's order: ${MANAGE_ROLES.join(", ")}`,
  );
  assert.ok(
    flat.includes(squash(SCOPES.map((s) => `"${s}"`).join(", "))),
    `Manage's scope list no longer matches this repo's order: ${SCOPES.join(", ")}`,
  );
  // ⚠ And the resolver itself is duplicated. If Manage stops having one, the panel
  // has stopped explaining what the server enforces (§14.1 requires a losing grant
  // to be shown as having lost).
  assert.ok(
    /export function effectiveRole/.test(src),
    "Manage no longer exports `effectiveRole` — the panel and the server would stop agreeing",
  );
});

// ---------------------------------------------------------------------------
// (6) §13.4's HISTORY → `history.ts`. ⚠ A deliberate SUPERSET, not an equality.
// ---------------------------------------------------------------------------

const MANAGE_HISTORY = "amalgative_sequence/src/model/history.ts";

/**
 * Manage's `HistoryKind` union, as text.
 *
 * ⚠ Parsed rather than string-matched so the assertion can be about MEMBERSHIP. The
 * relationship is a subset, so pinning the union's exact spelling would fail the
 * moment Manage adds a fourth local kind — which it is allowed to do.
 */
function manageHistoryKinds(src: string): Set<string> | null {
  const m = /export type HistoryKind\s*=([^;]+);/.exec(src);
  if (!m) return null;
  return new Set([...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!));
}

test("⚠⚠ (6) every kind the WIRE carries still exists in Manage — a subset, not equality", (t) => {
  const src = readSibling(MANAGE_HISTORY);
  if (src === null) return t.skip(`Manage checkout not present at ${sibling(MANAGE_HISTORY)}`);
  const kinds = manageHistoryKinds(src);
  assert.ok(kinds, "could not find Manage's `HistoryKind` union — the shape this coupling vendors");

  for (const kind of HistoryKindSchema.options) {
    assert.ok(kinds!.has(kind), `Manage's HistoryKind no longer includes \`${kind}\`, which this schema carries`);
  }

  /**
   * ⚠⚠ **Manage's union is deliberately WIDER, and asserting equality here would be
   * a test that fails on correct code.** `structure` is a local-only kind — an entry
   * about the sheet rather than a row, which is why it carries no `rowId` while
   * `HistoryEntrySchema` requires one. It therefore cannot cross this wire at all,
   * and D16 makes the SERVER the author of the entries that do.
   *
   * This is asserted rather than merely written down: if `structure` ever gains a
   * `rowId` and starts being minted server-side, the wire enum has to learn about it
   * and this line is where somebody finds that out.
   */
  assert.ok(
    kinds!.has("structure"),
    "Manage dropped `structure` — if that was deliberate, this coupling's superset note needs revisiting",
  );
  assert.equal(
    HistoryKindSchema.options.includes("structure" as never),
    false,
    "`structure` reached the wire enum — it has no rowId, which HistoryEntrySchema requires",
  );
});

// ---------------------------------------------------------------------------
// (10) DRAFT's version log → `draft.ts`. ⚠ Draft OWNS this one; this repo vendors.
// ---------------------------------------------------------------------------

const DRAFT_VERSION_LOG = "amalgative_draft/src/engine/version/versionLog.ts";
const DRAFT_WIRE = "amalgative_draft/src/net/draftWire.ts";
const DRAFT_ENTITY = "amalgative_draft/src/engine/scene/entity.ts";

/**
 * Source with block comments and whole-line `//` comments removed.
 *
 * ⚠ Needed because the files this reads are more comment than code, and a doc block
 * describing a field would otherwise be parsed as one. Checked against both files
 * first: neither contains a `://`, a regex literal or a string that could be eaten
 * by this, which is why it can be this blunt.
 */
function decommented(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

/**
 * The TOP-LEVEL members of a TypeScript interface, with which of them are optional.
 *
 * ⚠⚠ **Depth-tracked, and this was FALSIFIED rather than reasoned about.** `Delta`
 * declares `tables` as an inline object, and a scan that stops at the first `}` ends
 * at THAT object's closing brace — so every field declared after it is invisible.
 * Measured on the real file: the depth-tracked read returns
 * `label time author before after tables space`, and the flat one returns
 * `label time author before after tables before after` — `space` gone, and the
 * nested pair mistaken for two more of the delta's own halves.
 *
 * ⚠ **The consequence is a FALSE PASS, which is why it is worth the loop.** Removing
 * the tracking and adding a new field to Draft's `Delta` after `space` was tried: the
 * suite stayed green with the field unguarded. A subset assertion over a truncated
 * list checks the fields nobody was worried about.
 */
function interfaceMembers(src: string, name: string): { name: string; optional: boolean }[] | null {
  const bare = decommented(src);
  const open = new RegExp(`\\binterface\\s+${name}\\s*\\{`).exec(bare);
  if (!open) return null;
  let depth = 0;
  let flat = "";
  for (let i = open.index + open[0].length; i < bare.length; i++) {
    const c = bare[i]!;
    if (c === "{") depth++;
    else if (c === "}") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0) flat += c;
  }
  return [...flat.matchAll(/(?:readonly\s+)?([A-Za-z_$][\w$]*)(\??)\s*:/g)].map((m) => ({
    name: m[1]!,
    optional: m[2] === "?",
  }));
}

/** Which keys a zod object schema knows, and which of them it will accept as absent. */
function schemaFields(shape: Record<string, { safeParse(v: unknown): { success: boolean } }>) {
  const known = new Set(Object.keys(shape));
  const optional = new Set(
    Object.keys(shape).filter((k) => shape[k]!.safeParse(undefined).success),
  );
  return { known, optional };
}

/**
 * Assert Draft's declared interface fits inside a `.strict()` schema on this side.
 *
 * ⚠⚠ **The relationship is a SUBSET with a required-ness rule, not an equality, and
 * both halves of that are load-bearing:**
 *
 * - **A field Draft declares and this schema does not know is FATAL.** These schemas
 *   are `.strict()` and an invalid frame is answered with `bad_message` and dropped
 *   WHOLE, so one unknown key costs the entire push — the geometry batched with it
 *   included. This has now happened three times: `tables` (1.1.0), `space` (1.2.0)
 *   and `ref` (1.3.0).
 * - **A field Draft made OPTIONAL that this schema REQUIRES is equally fatal**, from
 *   the other end: every delta that omits it fails. Cheap to state, and the shape a
 *   "tighten the schema" change would take.
 * - **The reverse — a key here that Draft no longer declares — is NOT asserted**, and
 *   asserting it would fail on correct code. A field being retired must keep parsing
 *   while clients that still send it are in the field; this repo cannot know when the
 *   last one has updated, so keeping an accepted-but-unused key is the right state and
 *   not drift.
 */
function assertFitsSchema(
  members: { name: string; optional: boolean }[],
  shape: Record<string, { safeParse(v: unknown): { success: boolean } }>,
  what: string,
) {
  const { known, optional } = schemaFields(shape);
  for (const m of members) {
    assert.ok(
      known.has(m.name),
      `Draft's \`${what}\` declares \`${m.name}\` and this .strict() schema does not know it — ` +
        "every frame carrying that field is answered with `bad_message` and dropped WHOLE, " +
        "the rest of the push included. Add it here and bump DRAFT_SCHEMA_VERSION.",
    );
    if (m.optional) {
      assert.ok(
        optional.has(m.name),
        `Draft declares \`${what}.${m.name}\` as OPTIONAL and this schema requires it — ` +
          "every delta that omits it fails validation.",
      );
    }
  }
}

test("⚠⚠ (10) every field Draft's `Delta` can carry is one this .strict() schema knows", (t) => {
  const src = readSibling(DRAFT_VERSION_LOG);
  if (src === null) return t.skip(`Draft checkout not present at ${sibling(DRAFT_VERSION_LOG)}`);

  const members = interfaceMembers(src, "Delta");
  assert.ok(members, "could not find Draft's `Delta` interface — the shape this coupling vendors");
  /**
   * ⚠ **The vacuity guard, and it is not decoration.** Everything above is a subset
   * assertion, which an empty list satisfies perfectly: a rename, a reformat or a
   * switch to a `type` alias would leave this test green while comparing nothing. So
   * name a field that must be there and check the count is not one.
   */
  assert.ok(
    members!.some((m) => m.name === "label") && members!.some((m) => m.name === "before"),
    `parsed ${members!.length} members from Draft's \`Delta\` and \`label\`/\`before\` were not ` +
      "among them — the parse has gone blind, not the coupling",
  );
  assertFitsSchema(members!, DraftDeltaSchema.shape, "Delta");
});

test("⚠⚠ (10) every field Draft's `TableRecord` can carry is one this schema knows", (t) => {
  const src = readSibling(DRAFT_VERSION_LOG);
  if (src === null) return t.skip(`Draft checkout not present at ${sibling(DRAFT_VERSION_LOG)}`);

  const members = interfaceMembers(src, "TableRecord");
  assert.ok(members, "could not find Draft's `TableRecord` interface");
  assert.ok(
    members!.some((m) => m.name === "kind") && members!.some((m) => m.name === "value"),
    "parsed Draft's `TableRecord` and neither `kind` nor `value` was in it — the parse is blind",
  );
  assertFitsSchema(members!, DraftTableRecordSchema.shape, "TableRecord");
});

test("⚠ (10) the two frame shapes the transport READS still match this repo's", (t) => {
  const src = readSibling(DRAFT_WIRE);
  if (src === null) return t.skip(`Draft checkout not present at ${sibling(DRAFT_WIRE)}`);

  /**
   * ⚠ **These two are EQUALITIES where the pair above are subsets**, and the reason is
   * the direction of travel. `Delta` and `TableRecord` are Draft's own types going out
   * over the wire, so this side only has to accept them. `DraftBranch` and
   * `DraftLogEntry` are what this repo SENDS BACK and Draft narrows on arrival — a
   * field this side stopped sending is a field the client reads as `undefined`, which
   * `asDraftServerMsg` does not catch because it checks only the fields it reads.
   *
   * ⚠ **`forkSeq` is deliberately NOT `forkAt`.** Draft's own `BranchRecord` in
   * `versionLog.ts` spells it `forkAt`, and `branchFromWire` is the one place that
   * translates. Pinning the WIRE spelling here is the point: the rename is allowed to
   * exist, and is allowed to exist in exactly one function.
   */
  for (const [name, schema] of [
    ["DraftBranch", DraftBranchSchema],
    ["DraftLogEntry", DraftLogEntrySchema],
  ] as const) {
    const members = interfaceMembers(src, name);
    assert.ok(members, `could not find Draft's \`${name}\` interface in draftWire.ts`);
    assert.deepEqual(
      members!.map((m) => m.name).sort(),
      Object.keys(schema.shape).sort(),
      `Draft's vendored \`${name}\` and this repo's schema no longer carry the same fields`,
    );
  }
});

test("⚠⚠ (10) the author-tag alphabet agrees across all THREE copies of it", (t) => {
  const wire = readSibling(DRAFT_WIRE);
  const entity = readSibling(DRAFT_ENTITY);
  if (wire === null || entity === null) {
    return t.skip(`Draft checkout not present at ${sibling(DRAFT_WIRE)}`);
  }

  /**
   * ⚠⚠ **Three copies, and this repo MINTS the value the other two judge.**
   * `draftTagAt` hands out a tag, `draftWire.ts` refuses one that does not match, and
   * `entity.ts`'s `isAuthorTag` is the grammar Draft actually parses ids with. A
   * server whose alphabet is wider than the client's mints tags the client silently
   * discards — and a tag containing a `-` makes Draft read half of itself as the
   * sequence, which is an id that looks valid and collides.
   *
   * ⚠ Compared as SOURCE TEXT of the literal, because that is the only form all three
   * share: one is a `RegExp` here, one a `RegExp` there, one inlined in a function.
   */
  const literal = DRAFT_TAG_PATTERN.source;
  for (const [file, src] of [
    ["draftWire.ts", wire],
    ["entity.ts", entity],
  ] as const) {
    assert.ok(
      src.includes(literal),
      `Draft's ${file} no longer spells the tag alphabet /${literal}/ — this server would mint ` +
        "tags its client refuses, or accept ids its client cannot parse",
    );
  }
});

test("⚠ (10) the trunk, and the version stamp — the WEAKEST of these checks", (t) => {
  const log = readSibling(DRAFT_VERSION_LOG);
  const wire = readSibling(DRAFT_WIRE);
  if (log === null || wire === null) {
    return t.skip(`Draft checkout not present at ${sibling(DRAFT_VERSION_LOG)}`);
  }

  // The trunk is a real equality: a client and a server disagreeing about which chain
  // is the trunk would put a drawing's history on a branch nobody asked for.
  assert.ok(
    log.includes(`export const TRUNK = "${DRAFT_TRUNK}"`),
    `Draft's \`TRUNK\` no longer matches this repo's \`DRAFT_TRUNK\` ("${DRAFT_TRUNK}")`,
  );
  assert.ok(
    wire.includes(`DRAFT_TRUNK = "${DRAFT_TRUNK}"`),
    `Draft's vendored \`DRAFT_TRUNK\` no longer matches this repo's ("${DRAFT_TRUNK}")`,
  );

  /**
   * ⚠⚠ **Last, and deliberately labelled the weakest.** Both repos read `1.2.0` for a
   * whole session while `ref` was being rejected by a `.strict()` schema, because the
   * stamp is bumped by hand and drift IS the failure of that hand. This line catches a
   * bump made on one side only — worth having, and worth nobody mistaking for the
   * gate. The four tests above are the gate.
   */
  assert.ok(
    wire.includes(`DRAFT_SCHEMA_VERSION = "${DRAFT_SCHEMA_VERSION}"`),
    `Draft's \`DRAFT_SCHEMA_VERSION\` no longer matches this repo's (${DRAFT_SCHEMA_VERSION}) — ` +
      "one side of the pair was bumped and the other was not",
  );
});

// ---------------------------------------------------------------------------
// (11) & (12) Redline's HUDDLE & PLAN ROOM mirrors — THIS repo owns both
// ---------------------------------------------------------------------------

function extractConstList(src: string, name: string): string[] | null {
  const bare = decommented(src);
  const m = new RegExp(`export const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const;`).exec(bare);
  if (!m) return null;
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
}

function extractActionMap(src: string, name: string): Record<string, string> | null {
  const bare = decommented(src);
  const m = new RegExp(`export const ${name}\\s*=\\s*\\{([\\s\\S]*?)\\}\\s*as const`).exec(bare);
  if (!m) return null;
  return Object.fromEntries([...m[1]!.matchAll(/(\w+)\s*:\s*"(\w+)"/g)].map((x) => [x[1]!, x[2]!]));
}

const REDLINE_HUDDLE = "amalgative_redline/src/ipc/huddleProtocol.ts";
const REDLINE_PLANROOM = "amalgative_redline/src/ipc/planroomProtocol.ts";
const REDLINE_COLLAB = "amalgative_redline/src/ipc/collabProtocol.ts";

test("⚠⚠ (11) Redline's mirrored Huddle protocol matches this repo's schema, enums, and action table", (t) => {
  const src = readSibling(REDLINE_HUDDLE);
  if (src === null) return t.skip(`Redline checkout not present at ${sibling(REDLINE_HUDDLE)}`);

  assert.ok(
    src.includes(`HUDDLE_SCHEMA_VERSION = "${HUDDLE_SCHEMA_VERSION}"`),
    `Redline's HUDDLE_SCHEMA_VERSION no longer matches this repo's (${HUDDLE_SCHEMA_VERSION})`,
  );

  const enumPairs: [string, readonly string[]][] = [
    ["HUDDLE_STATES", HUDDLE_STATES],
    ["HUDDLE_INVITE_ROLES", HUDDLE_INVITE_ROLES],
    ["HUDDLE_ROLES", HUDDLE_ROLES],
    ["DOCUMENT_STATUSES", DOCUMENT_STATUSES],
    ["HUDDLE_MODES", HUDDLE_MODES],
    ["HUDDLE_ERROR_CODES", HUDDLE_ERROR_CODES],
  ];
  for (const [name, ours] of enumPairs) {
    const theirs = extractConstList(src, name);
    assert.ok(theirs, `could not find Redline's ${name} — the pattern has gone blind`);
    assert.deepEqual(theirs, [...ours], `Redline's ${name} has drifted from this repo's`);
  }

  const actions = extractActionMap(src, "HUDDLE_ACTIONS");
  assert.ok(actions, "could not find Redline's HUDDLE_ACTIONS — the pattern has gone blind");
  assert.ok(Object.keys(actions!).length >= 10, `only ${Object.keys(actions!).length} Huddle actions parsed`);
  assert.deepEqual(actions, { ...HUDDLE_ACTIONS }, "Redline's HUDDLE_ACTIONS has drifted from this repo's");
});

test("⚠⚠ (12) Redline's mirrored Plan Room protocol matches this repo's schema, enums, and action table", (t) => {
  const src = readSibling(REDLINE_PLANROOM);
  if (src === null) return t.skip(`Redline checkout not present at ${sibling(REDLINE_PLANROOM)}`);

  assert.ok(
    src.includes(`PLANROOM_SCHEMA_VERSION = "${PLANROOM_SCHEMA_VERSION}"`),
    `Redline's PLANROOM_SCHEMA_VERSION no longer matches this repo's (${PLANROOM_SCHEMA_VERSION})`,
  );

  const enumPairs: [string, readonly string[]][] = [
    ["PLANROOM_STATES", PLANROOM_STATES],
    ["PLANROOM_INVITE_ROLES", PLANROOM_INVITE_ROLES],
    ["PLANROOM_ROLES", PLANROOM_ROLES],
    ["PLANROOM_MODES", PLANROOM_MODES],
    ["LOCK_MODES", LOCK_MODES],
    ["PLANROOM_JOIN_REFUSALS", PLANROOM_JOIN_REFUSALS],
  ];
  for (const [name, ours] of enumPairs) {
    const theirs = extractConstList(src, name);
    assert.ok(theirs, `could not find Redline's ${name} — the pattern has gone blind`);
    assert.deepEqual(theirs, [...ours], `Redline's ${name} has drifted from this repo's`);
  }

  const actions = extractActionMap(src, "PLANROOM_ACTIONS");
  assert.ok(actions, "could not find Redline's PLANROOM_ACTIONS — the pattern has gone blind");
  assert.ok(Object.keys(actions!).length >= 15, `only ${Object.keys(actions!).length} Plan Room actions parsed`);
  assert.deepEqual(actions, { ...PLANROOM_ACTIONS }, "Redline's PLANROOM_ACTIONS has drifted from this repo's");
});

// ---------------------------------------------------------------------------
// (13) Live Room & Huddle CHAT — `chat.ts` ↔ Redline
// ---------------------------------------------------------------------------

test("⚠⚠ (13) Redline's mirrored live chat schema and WS frames match this repo's chat.ts", (t) => {
  const huddleSrc = readSibling(REDLINE_HUDDLE);
  const collabSrc = readSibling(REDLINE_COLLAB);
  if (huddleSrc === null || collabSrc === null) {
    return t.skip(`Redline checkout not present at ${sibling(REDLINE_HUDDLE)}`);
  }

  assert.ok(
    decommented(huddleSrc).includes(`CHAT_BODY_MAX = ${CHAT_BODY_MAX}`),
    `Redline's CHAT_BODY_MAX no longer matches this repo's (${CHAT_BODY_MAX})`,
  );

  const chatBlock = /export const ChatMessageSchema\s*=\s*z\s*\.object\(\{([\s\S]*?)\}\)/.exec(decommented(huddleSrc));
  assert.ok(chatBlock, "could not find Redline's ChatMessageSchema block in huddleProtocol.ts");
  for (const key of Object.keys(ChatMessageSchema.shape)) {
    assert.ok(
      new RegExp(`\\b${key}\\s*:`).test(chatBlock![1]!),
      `Redline's ChatMessageSchema is missing field \`${key}\` from chat.ts`,
    );
  }

  const collabSquashed = squash(decommented(collabSrc));
  for (const tag of ["chatSend", "chatHistoryReq", "chatMessage", "chatHistory"] as const) {
    assert.ok(
      collabSquashed.includes(`t:z.literal("${tag}")`),
      `Redline's collabProtocol.ts no longer declares live chat frame "${tag}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// (14) Self-hosted Identity (`/auth/*` + `/info`) ↔ Redline, Draft, Sequence
// ---------------------------------------------------------------------------

const REDLINE_AUTH = "amalgative_redline/src/ipc/serverAuthClient.ts";
const DRAFT_AUTH = "amalgative_draft/src/net/serverAuth.ts";
const SEQUENCE_INFO = "amalgative_sequence/src/sync/serverInfo.ts";

test("⚠⚠ (14) Redline, Draft, and Sequence agree on /info, /auth/* routes, and auth modes", (t) => {
  const redline = readSibling(REDLINE_AUTH);
  const draft = readSibling(DRAFT_AUTH);
  const sequence = readSibling(SEQUENCE_INFO);
  if (redline === null || draft === null || sequence === null) {
    return t.skip(`sibling auth clients not all present at ${sibling(REDLINE_AUTH)}`);
  }

  for (const [label, src] of [
    ["Redline", redline],
    ["Draft", draft],
    ["Sequence", sequence],
  ] as const) {
    for (const route of ["/auth/config", "/auth/email/start", "/auth/email/verify", "/auth/session", "/auth/logout"]) {
      assert.ok(src.includes(route), `${label} auth client missing route ${route}`);
    }
    for (const mode of ['"off"', '"optional"', '"required"']) {
      assert.ok(src.includes(mode), `${label} auth client missing mode ${mode}`);
    }
  }
  assert.ok(redline.includes('"/info"') || redline.includes("/info`"), "Redline missing /info endpoint");
  assert.ok(sequence.includes('"/info"') || sequence.includes("/info`"), "Sequence missing /info endpoint");
});

// ---------------------------------------------------------------------------
// (15) Draft Spaces HTTP client ↔ `draftSpaces.ts`
// ---------------------------------------------------------------------------

const DRAFT_SPACES_CLIENT = "amalgative_draft/src/net/draftSpacesClient.ts";

test("⚠⚠ (15) Draft's Draft Spaces HTTP client matches draftSpaces.ts routes and roles", (t) => {
  const src = readSibling(DRAFT_SPACES_CLIENT);
  if (src === null) return t.skip(`Draft checkout not present at ${sibling(DRAFT_SPACES_CLIENT)}`);

  for (const seg of ["/draft-spaces", "/draft-spaces/join", "/drawings", "/invites", "/invites/remove", "/checkpoint", "/assets", "/delete"]) {
    assert.ok(src.includes(seg), `Draft's draftSpacesClient.ts missing route segment ${seg}`);
  }
  for (const m of DRAFT_SPACE_MODES) {
    assert.ok(src.includes(`"${m}"`), `Draft's draftSpacesClient.ts missing mode "${m}"`);
  }
  for (const r of DRAFT_SPACE_INVITE_ROLES) {
    assert.ok(src.includes(`"${r}"`), `Draft's draftSpacesClient.ts missing invite role "${r}"`);
  }
  for (const r of DRAFT_SPACE_ROLES) {
    assert.ok(src.includes(`"${r}"`), `Draft's draftSpacesClient.ts missing role "${r}"`);
  }
});

// ---------------------------------------------------------------------------
// (16) Sequence Workspace Discovery (`permissionsApi.ts` + `transport.ts` + `protocol.ts`)
// ---------------------------------------------------------------------------

const SEQUENCE_PERMS_API = "amalgative_sequence/src/sync/permissionsApi.ts";
const SEQUENCE_TRANSPORT = "amalgative_sequence/src/sync/transport.ts";
const SEQUENCE_PROTOCOL = "amalgative_sequence/src/sync/protocol.ts";

test("⚠⚠ (16) Sequence's permissions API and WS handshake align with Server", (t) => {
  const permsSrc = readSibling(SEQUENCE_PERMS_API);
  const transSrc = readSibling(SEQUENCE_TRANSPORT);
  const protoSrc = readSibling(SEQUENCE_PROTOCOL);
  if (permsSrc === null || transSrc === null || protoSrc === null) {
    return t.skip(`Sequence checkout not present at ${sibling(SEQUENCE_PERMS_API)}`);
  }

  assert.ok(permsSrc.includes("/workspace/sheets"), "Sequence permissionsApi.ts missing /workspace/sheets");
  assert.ok(permsSrc.includes("/admin/permissions"), "Sequence permissionsApi.ts missing /admin/permissions");
  assert.ok(protoSrc.includes('CLIENT_PRODUCT = "sequence"'), 'Sequence protocol.ts must declare CLIENT_PRODUCT = "sequence"');
  assert.ok(transSrc.includes("product: CLIENT_PRODUCT"), "Sequence transport.ts must send product on hello");
  assert.ok(transSrc.includes('"row-deleted"'), "Sequence transport.ts must handle row-deleted refusals");
});

// ---------------------------------------------------------------------------
// (17) Amalgative Record client, event envelope & portal contract
// ---------------------------------------------------------------------------

const RECORD_CLIENT = "amalgative_record/src/ipc/server-client.ts";
const RECORD_PORTAL = "amalgative_record/src/portal/link.ts";
const RECORD_EVENT = "amalgative_record/src/log/event.ts";

test("⚠⚠ (17) Amalgative Record client, event envelope, and portal link contract match Server", (t) => {
  const clientSrc = readSibling(RECORD_CLIENT);
  const portalSrc = readSibling(RECORD_PORTAL);
  const eventSrc = readSibling(RECORD_EVENT);
  if (clientSrc === null || portalSrc === null || eventSrc === null) {
    return t.skip(`Record checkout not present at ${sibling(RECORD_CLIENT)}`);
  }

  for (const field of [
    "id",
    "workspace",
    "job",
    "binding",
    "expires",
    "revoked",
    "created",
    "openCount",
    "lastOpenedAt",
  ]) {
    assert.ok(
      new RegExp(`\\b${field}\\b`).test(clientSrc),
      `Record server-client.ts missing PortalLinkDto field \`${field}\``,
    );
  }

  for (const path of [
    "/events/sync",
    "/blobs/",
    "/portal-links",
    "/revoke",
    "/caldav/team/",
    "/carddav/directory/",
    "record_job",
  ]) {
    assert.ok(clientSrc.includes(path), `Record server-client.ts missing contract literal "${path}"`);
  }

  for (const reason of ["'unknown'", "'revoked'", "'expired'", "'wrong-scope'"]) {
    assert.ok(portalSrc.includes(reason), `Record portal/link.ts missing refusal code ${reason}`);
  }

  for (const field of ["id", "device", "clock", "wallClock", "deps", "seenAt", "actor", "subject", "workspace", "type", "payload"]) {
    assert.ok(
      new RegExp(`\\b${field}\\b`).test(eventSrc),
      `Record log/event.ts missing envelope field \`${field}\``,
    );
  }
});

// ---------------------------------------------------------------------------
// (18) Amalgative Mail 24/7 auto-reply contract
// ---------------------------------------------------------------------------

const MAIL_AUTO_REPLY = "lamb-mail/crates/lm-app/src/auto_reply.rs";

test("⚠⚠ (18) Amalgative Mail auto-reply routes and DTO fields match Server", (t) => {
  const src = readSibling(MAIL_AUTO_REPLY);
  if (src === null) return t.skip(`lamb-mail checkout not present at ${sibling(MAIL_AUTO_REPLY)}`);

  for (const route of ["/mail/auto-reply", "/mail/auto-reply/reset-log"]) {
    assert.ok(src.includes(route), `lamb-mail auto_reply.rs missing route "${route}"`);
  }

  for (const field of [
    "configured",
    "hasCredentials",
    "cooldownDays",
    "contactsOnly",
    "allowedContacts",
    "repliedCount",
    "lastPollAt",
    "lastError",
    "updatedAt",
  ]) {
    assert.ok(
      src.includes(`"${field}"`),
      `lamb-mail auto_reply.rs missing DTO field "${field}"`,
    );
  }
});
