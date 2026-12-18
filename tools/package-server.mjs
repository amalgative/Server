#!/usr/bin/env node
/**
 * Package the Apache-2.0 self-hosted server: one ZIP per OS with the official
 * Node runtime inside, plus a `latest.json` and `SHA256SUMS.txt`.
 *
 *   node tools/package-server.mjs                      # all four zips → dist/server/
 *   node tools/package-server.mjs --targets macos-arm64 --released 2026-09-24
 *   node tools/package-server.mjs --bundle-only --layout docker --out /out   # the Docker image's step
 *
 * Each zip holds `amalgative-server-<ver>-<target>/`:
 *   node/             the UNMODIFIED official Node runtime binary + its LICENSE
 *   server.mjs        the whole server, one esbuild bundle, with the build metadata baked in
 *   admin.html        read at runtime beside server.mjs (server.ts `new URL("./admin.html", …)`)
 *   server.env.example, start.sh | start.cmd, README.txt, THIRD_PARTY_NOTICES.txt
 *
 * `--released` (default: today, UTC) becomes `globalThis.__AMED_SERVER_BUILD__` via esbuild
 * `define` so `latest.json` and `/info` record the build date (there is no expiry or key gate).
 *
 * ⚠⚠ **NODE COMES ONLY FROM https://nodejs.org/dist/**, is cached OUTSIDE the repo
 * (`~/.cache/amed-node/`, or `--node-cache`), and every archive is checked against that
 * release's `SHASUMS256.txt` on EVERY run, cached or not. If `gpg` is present the
 * SHASUMS file's signature is checked too, against a keyring in the cache
 * (`<cache>/gnupg`) — never the user's own. A BAD signature or a checksum mismatch
 * stops the run; a missing key only warns (the checksum still has to match).
 *
 * ⚠ Pure Node on purpose — its own tar.gz / zip reader and zip writer, no `zip`,
 * `unzip` or `tar` — so it runs unchanged on the Mac, the Linux host and in the
 * Docker build stage. Nothing is uploaded: publishing is the owner's step.
 */
import { build as esbuild } from "esbuild";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, gunzipSync, inflateRawSync } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const APP = join(ROOT, "apps/self-hosted");
const ASSETS = join(APP, "package");

/** The Node line bundled into the zips (owner: Node 24 LTS). Pinned for reproducible builds. */
export const NODE_VERSION = "24.21.0";
const NODE_DIST = "https://nodejs.org/dist";

/** Our target name → nodejs.org archive platform, the manifest key, and the binary's path. */
export const TARGETS = {
  "windows-x64": { dist: "win-x64", ext: "zip", key: "windows", bin: "node.exe", out: "node/node.exe" },
  "windows-arm64": { dist: "win-arm64", ext: "zip", key: "windows-arm64", bin: "node.exe", out: "node/node.exe" },
  "macos-arm64": { dist: "darwin-arm64", ext: "tar.gz", key: "macos", bin: "bin/node", out: "node/bin/node" },
  "macos-x64": { dist: "darwin-x64", ext: "tar.gz", key: "macos-intel", bin: "bin/node", out: "node/bin/node" },
  "linux-x64": { dist: "linux-x64", ext: "tar.gz", key: "linux", bin: "bin/node", out: "node/bin/node" },
  "linux-arm64": { dist: "linux-arm64", ext: "tar.gz", key: "linux-arm64", bin: "bin/node", out: "node/bin/node" },
};

// ── args ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const a = { targets: Object.keys(TARGETS), out: join(ROOT, "dist/server"), layout: "zip", bundleOnly: false,
    released: new Date().toISOString().slice(0, 10), nodeVersion: NODE_VERSION, nodeCache: join(homedir(), ".cache/amed-node"), minify: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => { const x = argv[++i]; if (x === undefined) throw new Error(`${k} needs a value`); return x; };
    if (k === "--targets") a.targets = v().split(",");
    else if (k === "--out") a.out = v();
    else if (k === "--layout") a.layout = v();
    else if (k === "--released") a.released = v();
    else if (k === "--node-version") a.nodeVersion = v();
    else if (k === "--node-cache") a.nodeCache = v();
    else if (k === "--bundle-only") a.bundleOnly = true;
    else if (k === "--minify") a.minify = true;
    else if (k === "--no-minify") a.minify = false; // a readable bundle, for diagnosing a tester's report
    else throw new Error(`unknown argument ${k}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a.released) || !Number.isFinite(Date.parse(`${a.released}T00:00:00Z`))) throw new Error(`--released must be YYYY-MM-DD, got ${a.released}`);
  if (a.layout !== "zip" && a.layout !== "docker") throw new Error(`--layout must be zip or docker`);
  for (const t of a.targets) if (!TARGETS[t]) throw new Error(`unknown target ${t} (know: ${Object.keys(TARGETS).join(", ")})`);
  return a;
}

// ── the bundle ───────────────────────────────────────────────────────────────
/**
 * Bundle `server.ts` into `<dir>/server.mjs` with the build constant, and copy what it
 * reads at runtime. Returns the npm packages that went into it, for the notices.
 */
/* ⚠ Minified by DEFAULT — owner, 2026-09-24. The zip is published; the bundle inside it is
   the product's source. `keepNames` keeps function names, so a tester's stack trace still
   names the function that threw. */
export async function bundleServer(dir, { released, layout, minify = true }) {
  mkdirSync(dir, { recursive: true });
  const buildConst = { channel: "release", releasedOn: released, layout };
  const result = await esbuild({
    entryPoints: [join(APP, "src/server.ts")],
    outfile: join(dir, "server.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify,
    keepNames: minify,
    metafile: true,
    logLevel: "warning",
    legalComments: "eof",
    define: { "globalThis.__AMED_SERVER_BUILD__": JSON.stringify(buildConst) },
    /* ws's optional native speed-ups: required inside try/catch, absent is fine. */
    external: ["bufferutil", "utf-8-validate"],
    /* nodemailer and ws are CommonJS and `require` Node built-ins; an ESM bundle has
       no `require` unless we give it one. */
    banner: { js: 'import { createRequire as __amedCreateRequire } from "node:module";\nconst require = __amedCreateRequire(import.meta.url);' },
  });
  const text = readFileSync(join(dir, "server.mjs"), "utf8");
  /* ⚠ The define must have landed. If esbuild ever stops replacing the member
     expression, the bundle would silently read `globalThis` — i.e. be a key build. */
  if (/(?<!<define:)globalThis\.__AMED_SERVER_BUILD__/.test(text)) throw new Error("bundle still references __AMED_SERVER_BUILD__ — the build constant was not baked in");
  if (!text.includes(`"${released}"`)) throw new Error(`bundle does not contain its release date ${released}`);
  writeFileSync(join(dir, "admin.html"), readFileSync(join(APP, "src/admin.html")));
  writeFileSync(join(dir, "server.env.example"), readFileSync(join(ASSETS, "server.env.example")));

  await esbuild({
    entryPoints: [join(ROOT, "tools/doctor.mjs")],
    outfile: join(dir, "doctor.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    minify,
    keepNames: minify,
    logLevel: "warning",
    legalComments: "eof",
    external: ["bufferutil", "utf-8-validate"],
    banner: { js: 'import { createRequire as __amedCreateRequire } from "node:module";\nconst require = __amedCreateRequire(import.meta.url);' },
  });
  const pkgs = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) pkgs.add(m[1]);
  }
  return { packages: [...pkgs].sort(), bytes: Buffer.byteLength(text) };
}

// ── Node runtimes ────────────────────────────────────────────────────────────
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function download(url, dest) {
  if (!url.startsWith(`${NODE_DIST}/`)) throw new Error(`refusing to download from outside ${NODE_DIST}: ${url}`);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`GET ${url} → ${r.status}`);
  const tmp = `${dest}.part`;
  writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
  renameSync(tmp, dest);
}

/** Fetch (or reuse) and VERIFY the archives for these targets. Returns archive paths by target. */
export async function ensureNode(version, targets, cacheRoot, log = console.log) {
  const dir = join(cacheRoot, `v${version}`);
  mkdirSync(dir, { recursive: true });
  const base = `${NODE_DIST}/v${version}`;
  for (const f of ["SHASUMS256.txt", "SHASUMS256.txt.sig"]) if (!existsSync(join(dir, f))) await download(`${base}/${f}`, join(dir, f));
  const sums = new Map(readFileSync(join(dir, "SHASUMS256.txt"), "utf8").trim().split("\n").map((l) => { const [h, n] = l.trim().split(/\s+/); return [n, h]; }));

  /* The signature, if gpg exists. ⚠ Our own keyring in the cache, never the user's. */
  const gpg = spawnSync("gpg", ["--version"], { stdio: "ignore" }).status === 0;
  if (gpg) {
    const home = join(cacheRoot, "gnupg");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const v = spawnSync("gpg", ["--status-fd", "1", "--verify", join(dir, "SHASUMS256.txt.sig"), join(dir, "SHASUMS256.txt")], { env: { ...process.env, GNUPGHOME: home }, encoding: "utf8" });
    if (/\bBADSIG\b/.test(v.stdout)) throw new Error(`BAD GPG signature on ${base}/SHASUMS256.txt — stop`);
    if (/\bGOODSIG\b/.test(v.stdout)) log(`  node v${version}: SHASUMS256.txt signature GOOD (${/GOODSIG \S+ (.*)/.exec(v.stdout)?.[1] ?? "?"})`);
    else log(`  node v${version}: ⚠ signature NOT checked — the signer's key is not in ${home} (see nodejs/node README "Release keys")`);
  } else log(`  node v${version}: ⚠ gpg not installed — signature not checked, SHA-256 only`);

  const out = {};
  for (const t of targets) {
    const name = `node-v${version}-${TARGETS[t].dist}.${TARGETS[t].ext}`;
    const path = join(dir, name);
    if (!existsSync(path)) { log(`  downloading ${base}/${name}`); await download(`${base}/${name}`, path); }
    const want = sums.get(name);
    if (!want) throw new Error(`${name} is not listed in SHASUMS256.txt`);
    const got = sha256(readFileSync(path));
    if (got !== want) { rmSync(path); throw new Error(`${name}: SHA-256 ${got} ≠ SHASUMS256.txt ${want} — deleted, re-run to fetch again`); }
    log(`  ${name}: ${statSync(path).size} bytes, SHA-256 OK`);
    out[t] = path;
  }
  return out;
}

// ── archive readers (just enough for Node's own archives) ────────────────────
/** Files in a .tar.gz whose path (minus the top directory) is in `want`. */
function readTarGz(path, want) {
  const tar = gunzipSync(readFileSync(path));
  const found = {};
  let longName = null;
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    let name = longName ?? (str(345, 500) ? `${str(345, 500)}/${str(0, 100)}` : str(0, 100));
    longName = null;
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = body.toString("utf8").replace(/\0.*$/s, ""); continue; }
    if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8")); if (m) longName = m[1]; continue; }
    if (type !== "0" && type !== "\0") continue;
    const rel = name.split("/").slice(1).join("/");
    if (want.includes(rel)) found[rel] = Buffer.from(body);
  }
  return found;
}

/** Files in a .zip whose path (minus the top directory) is in `want`. */
function readZip(path, want) {
  const z = readFileSync(path);
  let eocd = z.length - 22;
  while (eocd >= 0 && z.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error(`${path}: not a zip`);
  const count = z.readUInt16LE(eocd + 10);
  let p = z.readUInt32LE(eocd + 16);
  const found = {};
  for (let i = 0; i < count; i++) {
    const method = z.readUInt16LE(p + 10), csize = z.readUInt32LE(p + 20);
    const nlen = z.readUInt16LE(p + 28), xlen = z.readUInt16LE(p + 30), clen = z.readUInt16LE(p + 32), lho = z.readUInt32LE(p + 42);
    const name = z.subarray(p + 46, p + 46 + nlen).toString("utf8");
    p += 46 + nlen + xlen + clen;
    const rel = name.split("/").slice(1).join("/");
    if (!want.includes(rel)) continue;
    const start = lho + 30 + z.readUInt16LE(lho + 26) + z.readUInt16LE(lho + 28);
    const data = z.subarray(start, start + csize);
    found[rel] = method === 0 ? Buffer.from(data) : inflateRawSync(data);
  }
  return found;
}

// ── zip writer ───────────────────────────────────────────────────────────────
/**
 * A plain zip (no zip64, no encryption), with Unix modes so `start.sh` and `node` stay
 * executable after `unzip` / Archive Utility. ⚠ Every timestamp is the RELEASE DATE,
 * so the same inputs make the same bytes.
 */
export function writeZip(dest, entries, released) {
  const d = new Date(`${released}T12:00:00Z`);
  const dosTime = 0, dosDate = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const dir = e.name.endsWith("/");
    const raw = dir ? Buffer.alloc(0) : e.data;
    const comp = dir ? raw : deflateRawSync(raw, { level: 9 });
    const method = dir ? 0 : 8;
    const crc = dir ? 0 : crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28);
    const mode = dir ? 0o40755 : 0o100000 | (e.mode ?? 0o644);
    ch.writeUInt32LE(((mode << 16) | (dir ? 0x10 : 0)) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp);
    centrals.push(ch, name);
    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  if (offset > 0xffffffff) throw new Error("zip over 4 GB — zip64 is not implemented");
  writeFileSync(dest, Buffer.concat([...locals, cd, end]));
}

// ── notices ──────────────────────────────────────────────────────────────────
function notices(packages, nodeVersion) {
  const parts = [
    "Amalgative Server — third-party notices",
    "",
    `node/  is the official Node.js v${nodeVersion} runtime from https://nodejs.org/dist/, unmodified.`,
    "       Its licence, and the licences of everything Node.js includes, are in node/LICENSE.",
    "",
    "server.mjs bundles these npm packages:",
  ];
  for (const p of packages) {
    const dir = join(ROOT, "node_modules", p);
    const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const lic = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    parts.push("", "=".repeat(78), `${p} ${meta.version} — ${meta.license ?? "see below"}`, "=".repeat(78), lic ? readFileSync(join(dir, lic), "utf8").trim() : "(no licence file in the package)");
  }
  return parts.join("\n") + "\n";
}

export function renderHomebrewFormula(version, sums) {
  const tag = `v${version}`;
  const urlFor = (target) => `https://github.com/amalgative/Server/releases/download/${tag}/amalgative-server-${version}-${target}.zip`;
  const block = (target) => {
    const sha = sums[`amalgative-server-${version}-${target}.zip`];
    return sha ? `      url "${urlFor(target)}"\n      sha256 "${sha}"` : null;
  };
  const macArm = block("macos-arm64");
  const macX64 = block("macos-x64");
  const linArm = block("linux-arm64");
  const linX64 = block("linux-x64");
  return [
    "class AmalgativeServer < Formula",
    '  desc "Apache-2.0 self-hosted collaboration server for Amalgative Redline, Draft, and Sequence"',
    '  homepage "https://amalgative.com/software/server/"',
    `  version "${version}"`,
    '  license "Apache-2.0"',
    "",
    "  on_macos do",
    macArm ? `    on_arm do\n${macArm}\n    end` : "",
    macX64 ? `    on_intel do\n${macX64}\n    end` : "",
    "  end",
    "",
    "  on_linux do",
    linArm ? `    on_arm do\n${linArm}\n    end` : "",
    linX64 ? `    on_intel do\n${linX64}\n    end` : "",
    "  end",
    "",
    "  def install",
    '    libexec.install Dir["*"]',
    '    (bin/"amalgative-server").write <<~EOS',
    "      #!/bin/sh",
    '      case "${1:-start}" in',
    `        doctor) shift; exec "#{libexec}/doctor.sh" "$@" ;;`,
    `        start) shift; exec "#{libexec}/start.sh" "$@" ;;`,
    `        *) exec "#{libexec}/start.sh" "$@" ;;`,
    "      esac",
    "    EOS",
    '    chmod 0755, bin/"amalgative-server"',
    "  end",
    "",
    "  test do",
    '    assert_match "Node", shell_output("#{bin}/amalgative-server doctor check || true")',
    "  end",
    "end",
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export function renderScoopManifest(version, sums) {
  const tag = `v${version}`;
  const arch = {};
  for (const [scoopKey, target] of [
    ["64bit", "windows-x64"],
    ["arm64", "windows-arm64"],
  ]) {
    const file = `amalgative-server-${version}-${target}.zip`;
    const sha = sums[file];
    if (sha) {
      arch[scoopKey] = {
        url: `https://github.com/amalgative/Server/releases/download/${tag}/${file}`,
        hash: sha,
        extract_dir: `amalgative-server-${version}-${target}`,
      };
    }
  }
  return (
    JSON.stringify(
      {
        version,
        description: "Apache-2.0 self-hosted collaboration server for Amalgative Redline, Draft, and Sequence",
        homepage: "https://amalgative.com/software/server/",
        license: "Apache-2.0",
        architecture: arch,
        bin: [["start.cmd", "amalgative-server"], "doctor.cmd"],
        persist: ["data", "server.env"],
        checkver: { github: "https://github.com/amalgative/Server" },
        autoupdate: {
          architecture: {
            "64bit": {
              url: "https://github.com/amalgative/Server/releases/download/v$version/amalgative-server-$version-windows-x64.zip",
              extract_dir: "amalgative-server-$version-windows-x64",
            },
            arm64: {
              url: "https://github.com/amalgative/Server/releases/download/v$version/amalgative-server-$version-windows-arm64.zip",
              extract_dir: "amalgative-server-$version-windows-arm64",
            },
          },
          hash: { url: "https://github.com/amalgative/Server/releases/download/v$version/SHA256SUMS.txt" },
        },
      },
      null,
      2,
    ) + "\n"
  );
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const a = parseArgs(process.argv.slice(2));
  const version = JSON.parse(readFileSync(join(APP, "package.json"), "utf8")).version;
  const canonical = version;

  if (a.bundleOnly) {
    const b = await bundleServer(a.out, { released: a.released, layout: a.layout, minify: a.minify });
    console.log(`bundle: ${join(a.out, "server.mjs")} (${b.bytes} bytes, ${a.layout}, released ${a.released})`);
    return;
  }

  console.log(`package-server: Amalgative Server ${canonical}, released ${a.released}, Node v${a.nodeVersion}`);
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim() || null;
  const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).stdout.trim() !== "";
  if (dirty) console.log("  ⚠ the working tree has uncommitted changes — this build is not reproducible from its commit");

  const archives = await ensureNode(a.nodeVersion, a.targets, a.nodeCache);
  mkdirSync(a.out, { recursive: true });
  const stage = join(a.out, ".bundle");
  rmSync(stage, { recursive: true, force: true });
  const b = await bundleServer(stage, { released: a.released, layout: "zip", minify: a.minify });
  const common = {
    "server.mjs": readFileSync(join(stage, "server.mjs")),
    "doctor.mjs": readFileSync(join(stage, "doctor.mjs")),
    "admin.html": readFileSync(join(stage, "admin.html")),
    "server.env.example": readFileSync(join(stage, "server.env.example")),
    "README.txt": readFileSync(join(ASSETS, "README.txt")),
    "THIRD_PARTY_NOTICES.txt": Buffer.from(notices(b.packages, a.nodeVersion)),
  };
  rmSync(stage, { recursive: true, force: true });

  const files = {}, sums = {}, sizes = {};
  for (const t of a.targets) {
    const T = TARGETS[t];
    const top = `amalgative-server-${canonical}-${t}`;
    const got = (T.ext === "zip" ? readZip : readTarGz)(archives[t], [T.bin, "LICENSE"]);
    if (!got[T.bin] || !got.LICENSE) throw new Error(`${archives[t]}: did not find ${T.bin} and LICENSE`);
    const windows = t.startsWith("windows");
    const entries = [{ name: `${top}/` }, { name: `${top}/node/` }];
    if (!windows) entries.push({ name: `${top}/node/bin/` });
    entries.push({ name: `${top}/${T.out}`, data: got[T.bin], mode: 0o755 }, { name: `${top}/node/LICENSE`, data: got.LICENSE });
    for (const [n, data] of Object.entries(common)) entries.push({ name: `${top}/${n}`, data });
    /* ⚠ CRLF forced here: git may check start.cmd out with LF (core.autocrlf), and
       cmd.exe misreads some LF-only batch files. */
    if (windows) {
      entries.push({ name: `${top}/start.cmd`, data: Buffer.from(readFileSync(join(ASSETS, "start.cmd"), "utf8").replace(/\r?\n/g, "\r\n")) });
      entries.push({ name: `${top}/doctor.cmd`, data: Buffer.from(readFileSync(join(ASSETS, "doctor.cmd"), "utf8").replace(/\r?\n/g, "\r\n")) });
    } else {
      entries.push({ name: `${top}/start.sh`, data: readFileSync(join(ASSETS, "start.sh")), mode: 0o755 });
      entries.push({ name: `${top}/doctor.sh`, data: readFileSync(join(ASSETS, "doctor.sh")), mode: 0o755 });
    }
    const zipName = `${top}.zip`;
    writeZip(join(a.out, zipName), entries, a.released);
    const buf = readFileSync(join(a.out, zipName));
    sums[zipName] = sha256(buf);
    sizes[T.key] = buf.length;
    files[T.key] = `https://dl.amalgative.com/server/${canonical}/${zipName}`;
    console.log(`  ${zipName}: ${buf.length} bytes  sha256 ${sums[zipName]}`);
  }

  /* The shape amalgative.com/index.js reads for a product (`product`, `display`,
     `canonical`, `released`, `files`), plus what a tester or a script checks against. */
  const byKey = Object.fromEntries(a.targets.map((t) => [TARGETS[t].key, sums[`amalgative-server-${canonical}-${t}.zip`]]));
  const latest = { product: "server", display: version, canonical, channel: "release", released: a.released, files, sha256: byKey, bytes: sizes, node: a.nodeVersion, commit, dirty };
  writeFileSync(join(a.out, "latest.json"), JSON.stringify(latest, null, 2) + "\n");
  writeFileSync(join(a.out, "SHA256SUMS.txt"), Object.entries(sums).map(([n, h]) => `${h}  ${n}`).join("\n") + "\n");
  writeFileSync(join(a.out, "amalgative-server.rb"), renderHomebrewFormula(canonical, sums));
  writeFileSync(join(a.out, "amalgative-server.scoop.json"), renderScoopManifest(canonical, sums));
  console.log(`  ${relative(process.cwd(), join(a.out, "latest.json"))}, SHA256SUMS.txt, Homebrew/Scoop manifests written. Nothing was uploaded.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  main().catch((e) => { console.error(`package-server: ${e.message}`); process.exit(1); });
}
