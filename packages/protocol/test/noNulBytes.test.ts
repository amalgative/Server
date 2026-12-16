import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * ⚠ **No source file may contain a literal NUL byte.** A repo-wide guard, ported
 * from `amalgative_manage/src/model/noNulBytes.test.ts` on 2026-07-30 — and **this
 * repo is where the bug was found most**: five of the family's instances were here.
 *
 * A literal `\0` in a template string is legal TypeScript and does exactly what the
 * author intended at runtime. What it also does is make the file **binary** to `rg`,
 * which prints no lines at all, and silent to `grep`, which prints nothing and exits
 * as though the identifier simply is not there. A search comes back empty and reads
 * as "that symbol is not in this file" — a confident, wrong answer rather than an
 * error, and the next step is usually to add something that is already there.
 *
 * Where it has bitten in THIS repo:
 *
 * - `sync-core/room.ts` — five, in a composite `docId + NUL + markupId` key. Fixed
 *   by nesting the map instead of composing a key.
 * - `cloud-control-plane/pool.ts` — one, in rendezvous hashing (`9381293`).
 *
 * Both are fixed; this test is what stops the next one. ⚠ **Verified before it was
 * written**, rather than assumed — a scan of `packages/` and `apps/` found zero, so
 * this guard went green on arrival and its value is entirely in the future.
 *
 * The fix is always the same and always free: write `\u0000` as an escape. The
 * string value and any hash of it are byte-identical; only the source encoding
 * changes. There is never a reason to have the literal, which is what makes this
 * worth a test rather than a line in a README.
 *
 * ⚠ **It lives in `packages/protocol/test/` for a boring reason** — `npm test`
 * globs `packages/ ** /test/ ** /*.test.ts` and `apps/ ** /test/ ** /*.test.ts`, so a
 * top-level `test/` directory would never run. It walks the whole repo regardless
 * of where it sits.
 */

/**
 * Repo root: this file is at `<root>/packages/protocol/test/`.
 *
 * ⚠⚠ **`fileURLToPath`, never `.pathname`.** A file URL is percent-encoded, so
 * `.pathname` hands back `Amalgative%20Server` for a directory named `Amalgative
 * Server` — and `%20` is a literal, non-existent filename to `readdirSync`, which
 * fails `ENOENT` on a path that is plainly right there. Any space ANYWHERE above
 * this repo breaks it, so it survives review on one machine and fails on the next.
 * `fileURLToPath` decodes; the nine other tests in this family already use it.
 */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SKIP = new Set(["node_modules", "dist", "target", ".git", "build", "coverage"]);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mjs|css|json|md)$/.test(entry)) out.push(full);
  }
  return out;
}

/** Every source file in the two workspace roots. */
function allSources(): string[] {
  return [...sourceFiles(join(ROOT, "packages")), ...sourceFiles(join(ROOT, "apps"))];
}

test("⚠ no source file contains a literal NUL byte — it makes grep lie", () => {
  const offenders: string[] = [];
  for (const file of allSources()) {
    const text = readFileSync(file, "utf8");
    const at = text.indexOf("\u0000");
    if (at !== -1) {
      const line = text.slice(0, at).split("\n").length;
      offenders.push(`${file.slice(ROOT.length)}:${line}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `literal NUL byte(s) found — write \\u0000 as an escape instead:\n  ${offenders.join("\n  ")}`,
  );
});

test("the guard is actually looking — it finds a NUL in a string it is given", () => {
  // ⚠ The control, and it is the whole reason this is two tests. A test that walks a
  // tree and asserts an empty array passes just as happily when the walk found NO
  // FILES — which is the failure `amalgative_manage`'s HANDOFF records as "a green
  // suite can mean the suite is not looking". The original version of this guard
  // caught four NULs in its own first draft; a version that walked nothing would
  // have caught none and looked identical.
  assert.notEqual("a\u0000b".indexOf("\u0000"), -1);
  const files = allSources();
  assert.ok(files.length > 40, `the walk only found ${files.length} files — it is not looking`);
  assert.ok(
    files.some((f) => f.endsWith(join("sync-core", "src", "room.ts"))),
    "the walk missed sync-core/src/room.ts, which held five of them",
  );
  assert.ok(
    files.some((f) => f.endsWith(join("cloud-control-plane", "src", "pool.ts"))),
    "the walk missed cloud-control-plane/src/pool.ts, which held the last one",
  );
});
