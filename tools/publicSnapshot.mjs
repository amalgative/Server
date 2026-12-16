#!/usr/bin/env node
/**
 * Builds and hygiene-checks the Apache-2.0 public snapshot of a commit. Never pushes.
 *
 *   node tools/publicSnapshot.mjs [sha] [--out DIR] [--checks-only]
 *
 * 1. Reads the exact committed tree via `git archive <sha>` (never the dirty working tree).
 * 2. Validates `tools/publicSnapshot.json` from that commit: every top-level entry must
 *    be classified once (published or excluded).
 * 3. Drops excluded top-level and nested paths.
 * 4. Scans every remaining published file for hashed personal/login/private-account words,
 *    legacy host markers, non-placeholder home paths, and secret-looking files/tokens.
 * 5. Unless `--checks-only`, runs `npm ci`, `npm run typecheck`, and `npm test` inside an
 *    isolated copy named `Server` with `CI=1`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { globToRegExp, patternMatches } from "./snapshotPatterns.mjs";

export { globToRegExp, patternMatches };

export const MANIFEST_PATH = "tools/publicSnapshot.json";
export const OUT_MARKER = ".publicSnapshot-out";
export const EXIT = { PASS: 0, FAIL: 1 };

/** SHA-256 of personal first/given name words, lower-case. */
export const PERSONAL_NAME_HASHES = new Set([
  "cccf52f3d03c5072ee64a136f74fc56b27e04f15ffe5d1d277d58ab18d94b327",
  "7cadab457ad8d811f134612436daaa5e5914b20dc2502865f714035b0f267680",
]);

/** SHA-256 of the developer login word, lower-case. Never exempt anywhere. */
export const LOGIN_HASHES = new Set([
  "d57ab2af82ebc3256081b244a13973741243c37e88347516af057d1d475ad21a",
]);

/** Union of all hashed personal/login words. */
export const FORBIDDEN = new Set([...PERSONAL_NAME_HASHES, ...LOGIN_HASHES]);

/** SHA-256 of the GitHub account that holds the private repositories, lower-case. Never exempt. */
export const PRIVATE_ACCOUNTS = new Set([
  "581e4e8ef3edd601085539b643e553db4b2f364961ccec79227e94f3377fa742",
]);

export const LEGACY_HOST_RE = new RegExp(
  ["\\bdh" + "_[a-z0-9_]+\\b", "dream" + "host", "dream" + "\\.io"].join("|"),
  "i",
);

const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");

/* -- arguments --------------------------------------------------------------- */

export function parseArgs(argv, env = process.env) {
  const o = {
    sha: "HEAD",
    repo: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
    out: `${(env.HOME ?? "").replace(/\/+$/, "")}/.cache/amed-public-snapshot/out-server`,
    checksOnly: false,
    problems: /** @type {string[]} */ ([]),
  };
  let gotSha = false;
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) o.problems.push(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") o.out = value(i++, a);
    else if (a === "--repo") o.repo = value(i++, a);
    else if (a === "--checks-only") o.checksOnly = true;
    else if (a.startsWith("--")) o.problems.push(`unknown option ${a}`);
    else if (!gotSha) {
      o.sha = a;
      gotSha = true;
    } else {
      o.problems.push(`unexpected argument ${a}`);
    }
  }
  if (o.out && !isAbsolute(o.out)) o.out = resolve(o.out);
  if (o.repo) o.repo = resolve(o.repo);
  return o;
}

/* -- the manifest ------------------------------------------------------------ */

export function manifestProblems(m) {
  const out = [];
  if (!m || typeof m !== "object") return ["the manifest is not a JSON object"];
  if (!m.published || typeof m.published !== "object" || Array.isArray(m.published)) {
    out.push("`published` must map each top-level name to a reason");
  }
  if (!Array.isArray(m.excluded)) out.push("`excluded` must be a list of { path, reason }");
  for (const e of m.excluded ?? []) {
    if (!e || typeof e.path !== "string" || !e.path) out.push(`an excluded entry has no path: ${JSON.stringify(e)}`);
    else if (typeof e.reason !== "string" || e.reason.trim().length < 8) {
      out.push(`excluded "${e.path}" has no reason`);
    }
  }
  for (const [k, v] of Object.entries(m.published ?? {})) {
    if (k.includes("/")) out.push(`published "${k}" is not a top-level name`);
    if (typeof v !== "string" || !v.trim()) out.push(`published "${k}" has no reason`);
  }
  for (const s of m.secretAllowFiles ?? []) {
    if (!s || typeof s.pattern !== "string" || !s.pattern || typeof s.reason !== "string" || !s.reason.trim()) {
      out.push(`malformed secretAllowFiles entry: ${JSON.stringify(s)}`);
    }
  }
  return out;
}

export function classifyTopLevel(entries, manifest) {
  const topExcluded = manifest.excluded.filter((e) => !e.path.replace(/\/+$/, "").includes("/"));
  const unclassified = [];
  const both = [];
  const table = [];
  for (const name of entries) {
    const pub = Object.hasOwn(manifest.published, name);
    const ex = topExcluded.find((e) => patternMatches(e.path, name));
    if (pub && ex) both.push(`${name} (published, and excluded by "${ex.path}")`);
    else if (!pub && !ex) unclassified.push(name);
    table.push({
      name,
      published: pub && !ex,
      reason: pub ? manifest.published[name] : ex?.reason ?? null,
      pattern: ex?.path ?? null,
    });
  }
  const stale = Object.keys(manifest.published).filter((n) => !entries.includes(n));
  return { unclassified, both, stale, table };
}

export function droppedFiles(files, manifest) {
  const out = new Map();
  for (const f of files) {
    const e = manifest.excluded.find((x) => patternMatches(x.path, f));
    if (e) out.set(f, { pattern: e.path, reason: e.reason });
  }
  return out;
}

/* -- the detectors ----------------------------------------------------------- */

export const isBinary = (bytes) => bytes.subarray(0, 8000).includes(0);

const humps = (run) => run.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);

export function wordsOf(text) {
  const out = [];
  for (const run of text.match(/[A-Za-z]+/g) ?? []) {
    for (const w of humps(run)) out.push(w.toLowerCase());
  }
  return out;
}

export function wordHits(text, hashes, cache = new Map()) {
  const lines = [];
  text.split("\n").forEach((line, i) => {
    for (const w of wordsOf(line)) {
      let bad = cache.get(w);
      if (bad === undefined) cache.set(w, (bad = hashes.has(sha256(w))));
      if (bad) {
        lines.push(i + 1);
        return;
      }
    }
  });
  return lines;
}

const decodeStrings = (bytes) => {
  const latin = new TextDecoder("latin1").decode(bytes);
  return `${latin}\n${latin.replace(/([\x20-\x7e])\x00/g, "$1")}`;
};

export function binaryWordHits(bytes, hashes, cache = new Map()) {
  let count = 0;
  for (const w of wordsOf(decodeStrings(bytes))) {
    let hit = cache.get(w);
    if (hit === undefined) cache.set(w, (hit = hashes.has(sha256(w))));
    if (hit) count++;
  }
  return count;
}

export function homeSpellings(homeDir) {
  if (!homeDir || !homeDir.trim()) return [];
  const h = homeDir.replace(/\/+$/, "");
  if (!h || h === "/") return [];
  const out = [h];
  if (h.startsWith("/home/")) out.push(`/var${h}`);
  else if (h.startsWith("/var/home/")) out.push(h.slice(4));
  return [...new Set(out)];
}

const LOGIN_PART = "[A-Za-z0-9._-]+";
const HOME_RES = [
  new RegExp(`(?:/var)?/home/(${LOGIN_PART})/`, "g"),
  new RegExp(`/Users/(${LOGIN_PART})/`, "g"),
  new RegExp(`[A-Za-z]:\\\\{1,2}Users\\\\{1,2}(${LOGIN_PART})\\\\`, "g"),
];

export function homePathsIn(text, placeholders, ownHomes = []) {
  const out = [];
  const mask = (path, login) => path.replace(login, `${login[0]}…(${login.length})`);
  for (const re of HOME_RES) {
    for (const m of text.matchAll(re)) if (!placeholders.has(m[1])) out.push(mask(m[0], m[1]));
  }
  for (const h of ownHomes) if (text.includes(h)) out.push(mask(h, h.split("/").filter(Boolean).pop() ?? ""));
  return [...new Set(out)];
}

export const SECRET_PATTERNS = [
  ["a private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----\s*[\r\n]+(?:[A-Za-z0-9-]+: [^\r\n]*[\r\n]+)*\s*[A-Za-z0-9+/=]{40,}/],
  ["a signing secret key", /untrusted comment: (?:rsign|minisign) encrypted secret key/],
  ["a signing secret key, base64", new RegExp(["rsign", "minisign"].map((k) => btoa(`untrusted comment: ${k} encrypted secret key`)).join("|"))],
  ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{20,}/],
  ["an Anthropic API key", /\bsk-ant-[a-z]+\d*-[A-Za-z0-9_-]{60,}/],
  ["an OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{40,}/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b|_authToken\s*=\s*[^\s$]{20,}/],
];

export function secretFileName(path) {
  const leaf = path.slice(path.lastIndexOf("/") + 1);
  if (/^\.env(\..+)?$/.test(leaf) && !/^\.env\.(example|sample|template)$/.test(leaf)) return "an environment file";
  if (/\.(pem|key|p12|pfx|jks|keystore|ppk)$/i.test(leaf)) return "a key or keystore file";
  if (/^id_(rsa|dsa|ecdsa|ed25519)$/.test(leaf)) return "an SSH private key";
  return null;
}

export function scanTree(root, files, ctx) {
  const refusals = [];
  const notes = [];
  const nameCache = new Map();
  const strictCache = new Map();
  const refuse = (rule, path, detail) => refusals.push({ rule, path, detail });
  const isSecretAllowed = (path) => ctx.secretAllowPatterns.some((p) => patternMatches(p, path));

  for (const path of files) {
    const bytes = readFileSync(join(root, path));
    const binary = isBinary(bytes);

    const allowPersonalNameOnly = ctx.personalNameAllowFiles.has(path);
    const nameHashes = allowPersonalNameOnly ? ctx.loginHashes : ctx.forbidden;

    if (wordHits(path, ctx.forbidden, nameCache).length) refuse("personal-word", path, "its NAME holds a forbidden word");
    if (binary) {
      const hits = binaryWordHits(bytes, nameHashes, allowPersonalNameOnly ? strictCache : nameCache);
      if (hits) refuse("personal-word", path, `${hits} hit${hits === 1 ? "" : "s"} in the binary`);
    } else {
      const lines = wordHits(bytes.toString("utf8"), nameHashes, allowPersonalNameOnly ? strictCache : nameCache);
      if (lines.length) refuse("personal-word", path, `line ${lines.slice(0, 8).join(", ")}`);
    }

    const text = binary ? decodeStrings(bytes) : bytes.toString("utf8");

    const accountLines = binary ? [] : wordHits(text, ctx.privateAccounts);
    const accountInBinary = binary && binaryWordHits(bytes, ctx.privateAccounts) > 0;
    if (accountLines.length || accountInBinary || wordHits(path, ctx.privateAccounts).length) {
      refuse("private-address", path, accountLines.length ? `line ${accountLines.slice(0, 8).join(", ")}` : "in the binary or its name");
    }

    if (LEGACY_HOST_RE.test(path) || LEGACY_HOST_RE.test(text)) {
      refuse("legacy-host", path, "contains legacy hosting reference");
    }

    const homes = homePathsIn(text, ctx.placeholders, ctx.ownHomes);
    if (homes.length) refuse("home-path", path, homes.slice(0, 5).join(", "));

    if (!isSecretAllowed(path)) {
      const named = secretFileName(path);
      if (named) refuse("secret", path, named);
      if (!binary) for (const [what, re] of SECRET_PATTERNS) if (re.test(text)) refuse("secret", path, `holds ${what}`);
    }
  }
  for (const p of ctx.personalNameAllowFiles) {
    if (!files.includes(p)) notes.push(`personalNameAllowFiles names ${p}, which is not in the published tree`);
  }
  return { refusals, notes };
}

export function contextFor(_tree, manifest, env = process.env) {
  return {
    problems: /** @type {string[]} */ ([]),
    ctx: {
      forbidden: FORBIDDEN,
      loginHashes: LOGIN_HASHES,
      privateAccounts: PRIVATE_ACCOUNTS,
      personalNameAllowFiles: new Set(Object.keys(manifest.personalNameAllowFiles ?? {})),
      secretAllowPatterns: (manifest.secretAllowFiles ?? []).map((s) => s.pattern),
      placeholders: new Set(manifest.homePaths?.placeholders ?? []),
      ownHomes: homeSpellings(env.HOME),
    },
  };
}

/* -- the output folder ------------------------------------------------------- */

function real(p) {
  const abs = resolve(p);
  let head = abs;
  const tail = [];
  while (!existsSync(head) && dirname(head) !== head) {
    tail.unshift(head.slice(dirname(head).length + 1));
    head = dirname(head);
  }
  return join(realpathSync(head), ...tail);
}

export function outRefusal(out, repo, env = process.env) {
  if (!isAbsolute(out)) return `--out must be absolute: ${out}`;
  const home = real((env.HOME ?? "").replace(/\/+$/, "") || "/");
  const o = real(out);
  const r = real(repo);
  if (o === "/" || o === home || o === r) return `--out ${o} is not a folder this tool may rebuild`;
  const rel = relative(r, o);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return `--out ${o} is inside the repository; the snapshot must be built outside it`;
  }
  if (!existsSync(o)) return null;
  if (!statSync(o).isDirectory()) return `--out ${o} is not a directory`;
  for (const g of [".git", "tree/.git"]) {
    if (existsSync(join(o, g))) {
      return `--out ${o} holds ${g} — a repository lives there. Clone the public repository into a folder of its own; this one is rebuilt on every run`;
    }
  }
  const entries = readdirSync(o);
  if (entries.length && !entries.includes(OUT_MARKER)) {
    return `--out ${o} is not empty and was not built by this tool (no ${OUT_MARKER}); refusing to delete it`;
  }
  return null;
}

/* -- running things ---------------------------------------------------------- */

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30, ...opts });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, stdout: r.stdout ?? "", error: r.error };
};
const git = (repo, ...args) => run("git", ["-C", repo, ...args]);

function removeEmptyDirs(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) removeEmptyDirs(join(dir, e.name));
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

function listFiles(dir, base = "") {
  const out = [];
  for (const e of readdirSync(join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, rel));
    else out.push(rel);
  }
  return out;
}

export function summaryText(s) {
  const out = [];
  out.push(`public snapshot of ${s.commit}`);
  out.push(`  ${s.filesPublished} files published, ${s.filesDropped} dropped, of ${s.filesInCommit}`);
  out.push("  top level:");
  for (const t of s.topLevel) out.push(`    ${t.published ? "published" : "EXCLUDED "}  ${t.name}${t.published ? "" : `  — ${t.reason}`}`);
  if (s.unusedExclusions.length) out.push(`  exclusions matching nothing in the commit (stale?): ${s.unusedExclusions.join(", ")}`);
  if (s.refusals.length) out.push(`  REFUSED on ${s.refusals.length}: ${[...new Set(s.refusals.map((r) => r.rule))].join(", ")}`);
  for (const [k, v] of Object.entries(s.steps)) out.push(`  ${k}: ${v}`);
  return out;
}

/* -- main -------------------------------------------------------------------- */

export function main(argv, env = process.env) {
  const say = (s = "") => process.stdout.write(`${s}\n`);
  const o = parseArgs(argv, env);
  const fail = (why) => {
    process.stderr.write(`\npublicSnapshot: REFUSED — ${why}\n`);
    return EXIT.FAIL;
  };
  if (o.problems.length) return fail(o.problems.join("; "));

  // 1. commit
  const rev = git(o.repo, "rev-parse", "--verify", "--quiet", `${o.sha}^{commit}`);
  if (rev.code !== 0) return fail(`${o.sha} is not a commit in ${o.repo}`);
  const sha = rev.stdout.trim();
  say(`commit ${sha}`);

  // 2. output folder
  const outWhy = outRefusal(o.out, o.repo, env);
  if (outWhy) return fail(outWhy);
  rmSync(o.out, { recursive: true, force: true });
  mkdirSync(o.out, { recursive: true });
  o.out = realpathSync(o.out);
  writeFileSync(join(o.out, OUT_MARKER), "Built by tools/publicSnapshot.mjs, rebuilt on every run. Never clone or git init here.\n");
  const tree = join(o.out, "tree");
  mkdirSync(tree);

  // 3. exact commit tree
  const archive = run("bash", ["-c", 'set -o pipefail; git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', "_", o.repo, sha, tree]);
  if (archive.code !== 0) return fail(`git archive failed:\n${archive.out}`);
  const lsTop = git(o.repo, "ls-tree", "--name-only", "-z", sha);
  const lsAll = git(o.repo, "ls-tree", "-r", "--name-only", "-z", sha);
  if (lsTop.code !== 0 || lsAll.code !== 0) return fail("git ls-tree failed");
  const top = lsTop.stdout.split("\0").filter(Boolean);
  const all = lsAll.stdout.split("\0").filter(Boolean);
  const extracted = listFiles(tree).sort();
  const listed = [...all].sort();
  if (extracted.length !== listed.length || extracted.some((f, i) => f !== listed[i])) {
    return fail(`the archive holds ${extracted.length} files and the commit lists ${listed.length} — they are not the same tree`);
  }

  // 4. manifest
  const manifestFile = join(tree, MANIFEST_PATH);
  if (!existsSync(manifestFile)) return fail(`${MANIFEST_PATH} is not in ${sha.slice(0, 8)}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch (e) {
    return fail(`${MANIFEST_PATH} is not JSON: ${e.message}`);
  }
  const mp = manifestProblems(manifest);
  if (mp.length) return fail(`${MANIFEST_PATH}:\n  ${mp.join("\n  ")}`);
  const cls = classifyTopLevel(top, manifest);
  const classProblems = [
    ...cls.unclassified.map((n) => `UNCLASSIFIED top-level entry: ${n} — add it to ${MANIFEST_PATH}, published or excluded, with a reason`),
    ...cls.both.map((n) => `CLASSIFIED TWICE: ${n}`),
    ...cls.stale.map((n) => `published "${n}" is not in the commit — a stale entry`),
  ];
  if (classProblems.length) return fail(`the top level is not fully classified:\n  ${classProblems.join("\n  ")}`);

  const { problems: ctxProblems, ctx } = contextFor(tree, manifest, env);
  if (ctxProblems.length) return fail(ctxProblems.join("; "));

  // 5. drop excluded
  const dropped = droppedFiles(all, manifest);
  for (const f of dropped.keys()) rmSync(join(tree, f), { force: true });
  removeEmptyDirs(tree);
  mkdirSync(tree, { recursive: true });
  const published = all.filter((f) => !dropped.has(f));
  const onDisk = listFiles(tree).sort();
  if (onDisk.length !== published.length) return fail(`after exclusion ${onDisk.length} files are on disk and ${published.length} are published`);

  // 6. scan published tree
  const scan = scanTree(tree, published, ctx);
  const droppedList = [...dropped].map(([path, d]) => ({ path, ...d }));
  writeFileSync(join(o.out, "dropped.json"), `${JSON.stringify({ commit: sha, dropped: droppedList }, null, 2)}\n`);

  const summary = {
    commit: sha,
    out: o.out,
    filesInCommit: all.length,
    filesPublished: published.length,
    filesDropped: dropped.size,
    topLevel: cls.table,
    unusedExclusions: manifest.excluded.filter((e) => !all.some((f) => patternMatches(e.path, f))).map((e) => e.path),
    refusals: scan.refusals,
    notes: scan.notes,
    steps: /** @type {Record<string, string>} */ ({}),
  };
  const writeSummary = () => {
    writeFileSync(join(o.out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(join(o.out, "summary.txt"), `${summaryText(summary).join("\n")}\n`);
  };
  writeSummary();

  say(`${published.length} of ${all.length} files published, ${dropped.size} dropped (${o.out}/dropped.json)`);
  for (const n of scan.notes) say(`  note  ${n}`);
  if (scan.refusals.length) {
    const lines = scan.refusals.map((r) => `${r.rule}  ${r.path}: ${r.detail}`);
    return fail(`${scan.refusals.length} finding(s) in the published tree:\n  ${lines.join("\n  ")}`);
  }

  // 7. clean install, typecheck, and test in an isolated standalone copy
  if (!o.checksOnly) {
    const work = join(o.out, "Server");
    const tmp = join(o.out, "tmp");
    cpSync(tree, work, { recursive: true });
    mkdirSync(tmp);
    const stepEnv = { ...env, TMPDIR: tmp, CI: "1" };
    const steps = [
      ["npm ci", "npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]],
      ["npm run typecheck", "npm", ["run", "typecheck"]],
      ["npm test", "npm", ["test"]],
    ];
    for (const [name, cmd, args] of steps) {
      say(`▶ ${name}`);
      const r = run(cmd, args, { cwd: work, env: stepEnv });
      writeFileSync(join(o.out, `${name.replace(/\s+/g, "-")}.log`), r.out);
      summary.steps[name] = r.code === 0 ? "ok" : `exit ${r.code}`;
      say(`  ${summary.steps[name]}`);
      writeSummary();
      if (r.code !== 0) break;
    }
  }

  say();
  for (const l of summaryText(summary)) say(l);
  const failedSteps = Object.entries(summary.steps).filter(([, v]) => v !== "ok");
  if (failedSteps.length) return fail(`step(s) failed: ${failedSteps.map(([k, v]) => `${k} (${v})`).join(", ")} — logs in ${o.out}`);
  return EXIT.PASS;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
