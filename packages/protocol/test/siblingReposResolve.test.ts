import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { siblingPath } from "./siblingRepo.ts";

/**
 * **A sibling a drift gate NAMES must exist — or the gate is dark and reads as green.**
 *
 * ## ⚠⚠ Why this file exists: six of the eight couplings were unwatched
 *
 * Measured 2026-09-19. `amalgative_editor` was renamed `amalgative_redline` and
 * `amalgative_manage` was renamed `amalgative_sequence`. Every constant naming an old
 * directory resolved to nothing, every dependent test called `t.skip`, and **the suite
 * reported 408 passing with couplings (1), (2), (4), (5), (6) and (7) never compared** —
 * including (1), the markup schema this entire wire format rests on.
 *
 * `siblingRepo.ts` already folds case, spaces and dashes, which is the correct rule and
 * is not the problem: **a rename is not a punctuation difference.** Its header argues
 * against an alias table and is right — so the fix was to name repos as GitHub names them
 * today, and this file is what makes the NEXT rename loud instead of silent.
 *
 * ## ⚠ What it asserts, and the bargain it strikes
 *
 * A bare clone has no siblings, and skipping there is correct — `gate.yml` checks out one
 * repo. So this only fires when the workspace **looks multi-repo**: when at least one
 * OTHER Amalgative checkout is present beside this one. Then every repo a gate names must
 * be a real checkout, not merely a directory.
 *
 * ⚠⚠ **Comments are stripped before scanning.** These files discuss the old names at
 * length in their prose — `vendorDrift.test.ts` alone mentions `amalgative_manage` eight
 * times in comments describing past incidents. Matching prose would report the very
 * history that explains the fix as a live defect. Today a guard in a sibling repo did
 * exactly that and invented one of its four findings.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../../../");

/** The files that resolve a sibling by name. Add one here when you add one there. */
const GATES = ["vendorDrift.test.ts", "comment.test.ts"] as const;

/** Source with block and line comments blanked — see the header. */
const withoutComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

/** Repo names a file builds a sibling path from, read from CODE only. */
function reposNamedIn(source: string): string[] {
  const out = new Set<string>();
  /* ⚠ `m[1]` is `string | undefined` under `noUncheckedIndexedAccess`; a capture that
     did not participate would silently add `undefined` to the set and then fail the
     resolve check with a useless name. Guarded rather than asserted non-null. */
  for (const m of withoutComments(source).matchAll(/["'`](amalgative[_a-z0-9.-]*)\//gi)) {
    const repo = m[1];
    if (repo) out.add(repo);
  }
  return [...out];
}

const read = (f: string) => readFileSync(resolve(HERE, f), "utf8");

/** Directories in the workspace root that look like an Amalgative checkout. */
function amalgativeDirs(): string[] {
  try {
    return readdirSync(ROOT).filter((d) => /amalgative/i.test(d));
  } catch {
    return [];
  }
}

/** ⚠ A real checkout, not a husk: an empty directory of the right name is not one. */
function isCheckout(abs: string): boolean {
  try {
    return statSync(abs).isDirectory() && readdirSync(abs).length > 0;
  } catch {
    return false;
  }
}

/**
 * ⚠⚠ **THE POSITIVE CONTROL, and it is not a formality.** Everything below is "no missing
 * repos", which an empty extraction satisfies perfectly — and a regex that has gone blind
 * extracts nothing and passes. So the pattern is proved against a synthetic string it MUST
 * match, and against a comment it must NOT.
 */
test("⚠⚠ THE CONTROL — the extractor finds a repo-qualified path, and ignores prose", () => {
  assert.deepEqual(reposNamedIn('const X = "amalgative_zzz/src/a.ts";'), ["amalgative_zzz"]);
  assert.deepEqual(
    reposNamedIn('/* we used to read "amalgative_zzz/src/a.ts" */ const X = 1;'),
    [],
    "a repo named only in a COMMENT was read as a live path — prose would be reported as a defect",
  );
});

test("⚠ the gate list is not stale — every file it names is really there", () => {
  for (const g of GATES) assert.ok(read(g).length > 0, `${g} is not where this file thinks it is`);
});

test("⚠⚠ every sibling repo a drift gate NAMES is a real checkout — or the gate is DARK", () => {
  const siblings = amalgativeDirs().filter((d) => d !== "amalgative_editor_servers");
  if (siblings.length === 0) return; /* bare clone — nothing to mismatch, skipping is right */

  const named = new Set<string>();
  for (const g of GATES) for (const r of reposNamedIn(read(g))) named.add(r);

  /* ⚠ Assert the SIZE before the content: an empty set would satisfy the loop below. */
  assert.ok(
    named.size > 0,
    "extracted no repo names at all — the pattern has gone blind and this whole check is vacuous",
  );

  const missing = [...named].filter((r) => !isCheckout(siblingPath(`${r}/`)));
  assert.deepEqual(
    missing,
    [],
    `these drift gates name a sibling repo that is NOT a checkout here, while the workspace ` +
      `does contain Amalgative repos (${siblings.join(", ")}). A gate that cannot find its ` +
      `sibling SKIPS, and a skip reads as GREEN — the coupling stops being compared with ` +
      `nothing saying so. ⚠ If a repo was RENAMED, update the name; do not add an alias ` +
      `table (see siblingRepo.ts). If it is genuinely not checked out here, that is what ` +
      `this test is telling you.`,
  );
});
