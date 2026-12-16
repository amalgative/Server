import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/**
 * Where a SIBLING REPO's file lives on this disk — the one lookup every cross-repo
 * coupling in this package depends on.
 *
 * ⚠⚠ **This exists because there were THREE copies of it and they did not agree.**
 * `vendorDrift.test.ts` and `comment.test.ts` each resolved siblings themselves, and
 * when the resolution was taught about directory naming on 2026-08-11 only the first
 * was updated. `comment.test.ts` went on skipping — and a skipping drift test is
 * **green**, so the suite reported 407 passing and nothing pointed at the coupling
 * that had quietly stopped being checked. It was found by reading the skip count, not
 * by anything failing. One copy, imported, is the fix for that class of defect rather
 * than for that instance of it.
 *
 * ⚠ Not a `.test.ts` file, deliberately: `npm test` globs `test/ ** / *.test.ts`, so
 * this is typechecked and imported but never run as a suite of its own.
 */

/**
 * ⚠⚠ **A sibling repo is matched on a NORMALISED directory name, not a literal one.**
 *
 * Callers name repos the way GitHub does — `amalgative_manage/src/...` — which is what
 * CI checks out. A working checkout may sit in a directory called `Amalgative Manage`,
 * because the remote's name does not constrain the local disk. A literal lookup then
 * finds nothing, the read returns `null`, and every dependent test calls `t.skip`:
 * **the suite reports GREEN with the coupling never compared**, which is the one
 * failure these guards exist to prevent and the one they cannot report.
 *
 * Folding case, spaces and dashes to underscores makes `Amalgative Manage`,
 * `amalgative_manage` and `Amalgative-Manage` all resolve to the same repo.
 *
 * ⚠ **Folding rather than an alias table, deliberately.** A table listing one
 * machine's folder names would commit a local layout to a repo shared with CI and
 * every future checkout, and would need editing on the next rename. Normalisation
 * encodes the RULE; a table encodes one instance of it.
 *
 * ⚠ **It does not weaken the skip.** A genuinely absent checkout still matches
 * nothing, still skips, and still names the path it looked for — which `gate.yml`
 * depends on for its one-repo CI run, and which is why nothing here asserts a count.
 */
const normalise = (name: string) => name.toLowerCase().replace(/[\s-]+/g, "_");

/** The workspace root — four levels up from `packages/protocol/test/`. */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../");

let rootEntries: string[] | null = null;

/** The directory in the workspace root whose name normalises to `repo`, if one exists. */
function repoDir(repo: string): string | null {
  if (rootEntries === null) {
    try {
      rootEntries = readdirSync(ROOT);
    } catch {
      rootEntries = [];
    }
  }
  const want = normalise(repo);
  return rootEntries.find((entry) => normalise(entry) === want) ?? null;
}

/**
 * The absolute path a sibling file would have, given a repo-qualified relative path
 * such as `amalgative_manage/src/model/commentWire.ts`.
 *
 * ⚠ Always returns a string, including when the repo is absent — callers interpolate
 * it into their `t.skip` message, and a skip that cannot say where it looked is a skip
 * nobody ever fixes. With no match it falls back to the literal name, so the message
 * names what was searched for.
 */
export function siblingPath(relative: string): string {
  const slash = relative.indexOf("/");
  const repo = slash < 0 ? relative : relative.slice(0, slash);
  const rest = slash < 0 ? "" : relative.slice(slash + 1);
  return resolve(ROOT, repoDir(repo) ?? repo, rest);
}
