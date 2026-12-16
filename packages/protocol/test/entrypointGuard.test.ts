import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * ⚠⚠⚠ **Every app's `src/server.ts` under `apps/` decides whether it was RUN or
 * IMPORTED, and a wrong answer exits 0 having served nothing.**
 *
 * All three carried `import.meta.url === \`file://${process.argv[1]}\`` — a file URL
 * compared against a filesystem path by gluing a scheme onto the front of it. A URL
 * is percent-ENCODED and a path is not, so on a checkout at `~/Dev/Amalgative Server/`
 * the two sides read `Amalgative%20Server` and `Amalgative Server`, the guard is
 * FALSE, and the `if` body never runs.
 *
 * ⛔ **What that looks like from outside is the whole problem.** `npm run self-hosted`
 * prints its banner, loads its modules, and EXITS 0. No error, no stack, no port. The
 * next person debugs the client. Measured 2026-09-11 on this host: the process
 * returned in well under a second and `ss -ltn` showed nothing on the port.
 *
 * ⚠ It is a property of WHERE THE CHECKOUT SITS, not of the commit — green on
 * `~/dev/servers`, dead on `~/Dev/Amalgative Server`. No amount of reading the diff
 * on the first machine reveals it. Same family as `f4fd548`'s `.pathname` fix in
 * `noNulBytes.test.ts`, one directory over.
 *
 * ▶ **This test does not read the line — it RUNS it.** Each server's actual
 * `invokedDirectly` expression is lifted out of the source byte-for-byte, written
 * into a fixture module inside a temp directory whose name CONTAINS A SPACE, and
 * executed. The old idiom prints `false` there; the fixed one prints `true`. A
 * textual check would pass any spelling that merely looked careful.
 *
 * ⚠⚠ **Sizes are asserted before contents** — CLAUDE.md's vacuity rule. A glob that
 * matches nothing and a repo with no defects produce the same empty offender list,
 * and they are not the same thing. If `apps/` is ever reorganised this test fails
 * loudly rather than passing over zero files.
 */

/** The workspace root — three levels up from `packages/protocol/test/`. */
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** ⚠ `fileURLToPath`, not `.pathname`: this file's own path may contain a space. */
const APPS = join(ROOT, "apps");

interface Entrypoint {
  /** `self-hosted`, `cloud-session-server`, … */
  app: string;
  file: string;
  /** The `const invokedDirectly = …;` line, verbatim. */
  line: string;
}

function entrypoints(): Entrypoint[] {
  const found: Entrypoint[] = [];
  for (const app of readdirSync(APPS)) {
    const file = join(APPS, app, "src", "server.ts");
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    /* The whole `const invokedDirectly = …;` STATEMENT, which may span lines — lifted
       verbatim, because the statement is the thing under test. */
    const statements = [...text.matchAll(/^const invokedDirectly\b[\s\S]*?;\s*$/gm)].map((m) => m[0]);
    assert.equal(
      statements.length,
      1,
      `apps/${app}/src/server.ts should declare exactly one \`invokedDirectly\`, found ${statements.length}. ` +
        `Every app in apps/ is launched by a \`npm run\` script and needs this guard.`,
    );
    found.push({ app, file, line: statements[0]! });
  }
  return found;
}

test("⚠ every apps/*/src/server.ts is found and declares an entrypoint guard", () => {
  const eps = entrypoints();
  // ⚠⚠ Size first. Zero entrypoints is a broken glob, not a clean repo.
  assert.ok(
    eps.length >= 3,
    `expected at least the three servers under ${APPS}, found ${eps.length}: ${eps.map((e) => e.app).join(", ")}`,
  );
});

test("⛔ no entrypoint guard glues `file://` onto process.argv[1]", () => {
  const offenders = entrypoints()
    .filter((e) => e.line.includes("file://"))
    .map((e) => `apps/${e.app}/src/server.ts: ${e.line.trim()}`);
  assert.deepEqual(
    offenders,
    [],
    "a file URL is percent-encoded and a path is not; use fileURLToPath(import.meta.url) === process.argv[1].\n" +
      offenders.join("\n"),
  );
});

test("⚠⚠ each server's OWN guard expression answers true when run from a path containing a space", () => {
  const eps = entrypoints();
  assert.ok(eps.length >= 3, `nothing to execute — found ${eps.length} entrypoints`);

  // ⚠ The space is what the whole test is about, so it is asserted, not assumed.
  const dir = mkdtempSync(join(tmpdir(), "amed entrypoint "));
  assert.ok(dir.includes(" "), `the fixture directory must contain a space, got ${dir}`);

  try {
    for (const ep of eps) {
      const fixture = join(dir, `${ep.app}.mjs`);
      writeFileSync(
        fixture,
        [
          'import { fileURLToPath } from "node:url";',
          'import { realpathSync } from "node:fs";',
          ep.line, // ⚠ verbatim from the server source — this is the thing under test
          "console.log(String(invokedDirectly));",
          "",
        ].join("\n"),
        "utf8",
      );
      const out = execFileSync(process.execPath, [fixture], { encoding: "utf8" }).trim();
      assert.equal(
        out,
        "true",
        `apps/${ep.app}/src/server.ts's guard reports "${out}" when the module IS the entrypoint, ` +
          `because ${fixture} contains a space. That server would exit 0 without listening.\n  ${ep.line.trim()}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("✅ CONTROL — the old idiom really does fail in the same fixture, so the check above can fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "amed entrypoint control "));
  assert.ok(dir.includes(" "), `the fixture directory must contain a space, got ${dir}`);
  try {
    const fixture = join(dir, "old-idiom.mjs");
    writeFileSync(
      fixture,
      [
        'import { fileURLToPath } from "node:url";',
        "const invokedDirectly = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;",
        "console.log(String(invokedDirectly));",
        "",
      ].join("\n"),
      "utf8",
    );
    const out = execFileSync(process.execPath, [fixture], { encoding: "utf8" }).trim();
    assert.equal(
      out,
      "false",
      "the pre-fix idiom answered TRUE from a directory containing a space — the fixture is not " +
        `exercising the defect and the test above proves nothing. Fixture: ${fixture}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("✅ CONTROL — and the fixed idiom answers false when the module is merely IMPORTED", () => {
  const dir = mkdtempSync(join(tmpdir(), "amed entrypoint import "));
  try {
    const lib = join(dir, "lib.mjs");
    const main = join(dir, "main.mjs");
    writeFileSync(
      lib,
      [
        'import { fileURLToPath } from "node:url";',
        "const invokedDirectly = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];",
        "console.log(String(invokedDirectly));",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(main, `import ${JSON.stringify("." + sep + "lib.mjs")};\n`, "utf8");
    const out = execFileSync(process.execPath, [main], { encoding: "utf8" }).trim();
    assert.equal(out, "false", "an IMPORTED module must not start a server; the guard is not a constant `true`");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⚠⚠⚠ each server's guard answers true when started THROUGH A SYMLINK — on every platform", async () => {
  /*
   * The case that was live and misread. Node resolves `import.meta.url` to the REAL path
   * and leaves `process.argv[1]` as typed, so a server started through any symlink compared
   * two strings for one file. On a Mac that happens for free (tmpdir is /var -> /private/var),
   * which is why the test above failed there for weeks and was called environmental. This
   * one builds the symlink explicitly, so the defect fails the suite on Linux as well.
   */
  const { symlinkSync } = await import("node:fs");
  const eps = entrypoints();
  assert.ok(eps.length >= 3, `nothing to execute — found ${eps.length} entrypoints`);
  const real = mkdtempSync(join(tmpdir(), "amed-real-"));
  const link = `${real}-link`;
  symlinkSync(real, link, "dir");
  try {
    for (const ep of eps) {
      writeFileSync(
        join(real, `${ep.app}.mjs`),
        ['import { fileURLToPath } from "node:url";', 'import { realpathSync } from "node:fs";', ep.line, "console.log(String(invokedDirectly));", ""].join("\n"),
        "utf8",
      );
      const out = execFileSync(process.execPath, [join(link, `${ep.app}.mjs`)], { encoding: "utf8" }).trim();
      assert.equal(out, "true", `apps/${ep.app}/src/server.ts's guard reports "${out}" when started through a symlink — that server would exit 0 without listening.\n  ${ep.line.trim()}`);
    }
  } finally {
    rmSync(link, { force: true });
    rmSync(real, { recursive: true, force: true });
  }
});
