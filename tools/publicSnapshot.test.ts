import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FORBIDDEN,
  LOGIN_HASHES,
  PRIVATE_ACCOUNTS,
  classifyTopLevel,
  droppedFiles,
  globToRegExp,
  homePathsIn,
  manifestProblems,
  patternMatches,
  scanTree,
} from "./publicSnapshot.mjs";

test("globToRegExp and patternMatches handle exact, directory, and wildcard patterns", () => {
  assert.equal(patternMatches("CLAUDE.md", "CLAUDE.md"), true);
  assert.equal(patternMatches(".devenv", ".devenv/viewport.env"), true);
  assert.equal(patternMatches("docs/LICENSING.md", "docs/LICENSING.md"), true);
  assert.equal(patternMatches("docs/*.md", "docs/LICENSING.md"), true);
  assert.equal(patternMatches("docs/*.md", "docs/sub/a.md"), false);
  assert.equal(patternMatches("docs/**", "docs/sub/a.md"), true);
  assert.equal(globToRegExp("a*b").test("axxb"), true);
});

test("tools/publicSnapshot.json is structurally valid and covers every tracked top-level entry", () => {
  const manifest = JSON.parse(readFileSync(new URL("./publicSnapshot.json", import.meta.url), "utf8"));
  assert.deepEqual(manifestProblems(manifest), []);
  const cls = classifyTopLevel(
    [
      ".devenv",
      ".dockerignore",
      ".env.example",
      ".github",
      ".gitignore",
      "CHANGELOG.md",
      "CLAUDE.md",
      "CONTRIBUTING.md",
      "LICENSE",
      "Last_session.md",
      "Licence_ideas.md",
      "NOTICE",
      "README.md",
      "SECURITY.md",
      "apps",
      "cloud-private",
      "docs",
      "infra",
      "package-lock.json",
      "package.json",
      "packages",
      "tools",
      "tsconfig.base.json",
      "tsconfig.json",
    ],
    manifest,
  );
  assert.deepEqual(cls.unclassified, []);
  assert.deepEqual(cls.both, []);
  assert.deepEqual(cls.stale, []);
});

test("droppedFiles removes nested exclusions while keeping sibling files", () => {
  const manifest = JSON.parse(readFileSync(new URL("./publicSnapshot.json", import.meta.url), "utf8"));
  const dropped = droppedFiles(
    ["docs/HUDDLE.md", "docs/LICENSING.md", ".github/workflows/gate.yml", ".github/workflows/couplings.yml", "CLAUDE.md"],
    manifest,
  );
  assert.equal(dropped.has("docs/HUDDLE.md"), false);
  assert.equal(dropped.has(".github/workflows/gate.yml"), false);
  assert.equal(dropped.has("docs/LICENSING.md"), true);
  assert.equal(dropped.has(".github/workflows/couplings.yml"), true);
  assert.equal(dropped.has("CLAUDE.md"), true);
});

test("homePathsIn allows configured placeholders and flags real home paths", () => {
  const placeholders = new Set(["user", "dev"]);
  const who = ["ali", "ce"].join("");
  assert.deepEqual(homePathsIn("/home/user/project and C:\\Users\\dev\\code", placeholders, [`/home/${who}`]), []);
  assert.equal(homePathsIn(`/home/${who}/project`, placeholders, []).length, 1);
  assert.equal(homePathsIn(`/var/home/${who}/project`, placeholders, []).length, 1);
  assert.equal(homePathsIn(`/Users/${who}/project`, placeholders, []).length, 1);
});

test("scanTree catches secrets and private env files outside secretAllowFiles", () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-snap-test-"));
  try {
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "sub/.env"), "SECRET=1\n");
    writeFileSync(join(dir, "sub/token.txt"), `${"AKIA"}${"IOSFODNN7EXAMPLE"}\n`);
    const res = scanTree(dir, ["sub/.env", "sub/token.txt"], {
      forbidden: FORBIDDEN,
      loginHashes: LOGIN_HASHES,
      privateAccounts: PRIVATE_ACCOUNTS,
      personalNameAllowFiles: new Set(),
      secretAllowPatterns: [],
      placeholders: new Set(["user"]),
      ownHomes: [],
    });
    assert.ok(res.refusals.some((r) => r.path === "sub/.env" && r.rule === "secret"));
    assert.ok(res.refusals.some((r) => r.path === "sub/token.txt" && r.rule === "secret"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
