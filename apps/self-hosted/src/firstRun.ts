/**
 * The packaged server's launch step: find its settings, create them on the first
 * run, and say where to connect.
 *
 * Only a PACKAGED build runs this (`build.ts` PACKAGED); a source checkout is
 * configured by its environment exactly as before. A tester who unzips the download
 * and runs `start.sh` / `start.cmd` gets, with nothing to edit:
 *
 * 1. **`server.env`** created beside the server (zip) or in the data volume (Docker),
 *    from the shipped `server.env.example`, with a random admin token and host code.
 * 2. **The data directory pinned to the PACKAGE, not the working directory.** A
 *    double-clicked `start.cmd` runs with whatever cwd Explorer chose, and a relative
 *    `./data` resolved against that would put the rooms database somewhere different
 *    on every launch — a server that "loses" everything on restart.
 * 3. **A banner** with the LAN addresses, the admin console URL and the host code.
 *
 * ⚠⚠ **THE ADMIN TOKEN IS PRINTED ONCE — on the run that generated it — and never
 * again.** After that it lives only in `server.env` (mode 0600), and the banner names
 * the file instead. A console log is copied into support mail, screenshots and
 * `docker logs`; a token that reappeared on every start would be in all of them.
 *
 * ⚠ **Precedence: a NON-EMPTY environment variable beats the file.** Empty counts as
 * unset, so a compose file's `AMED_HOST_CODE: ${AMED_HOST_CODE:-}` does not blank the
 * generated code. To clear a setting, edit `server.env`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { parseEnv } from "node:util";
import { newCode } from "./huddles.ts";
import type { PackagedBuild } from "./build.ts";

export const SETTINGS_FILE = "server.env";
export const SETTINGS_TEMPLATE = "server.env.example";

export interface LaunchPlan {
  /** The environment the server should be configured from: the process env over the file. */
  env: NodeJS.ProcessEnv;
  settingsFile: string;
  dataDir: string;
  /** True when THIS run created `settingsFile`. */
  firstRun: boolean;
  /**
   * The admin token — present ONLY on the run that generated it. ⚠ Never populated
   * from the file: a later run must have nothing to print.
   */
  newAdminToken?: string;
}

export interface PrepareOptions {
  build: Pick<PackagedBuild, "layout">;
  /** The directory the bundle (`server.mjs`) sits in — the package root. */
  bundleDir: string;
  env: NodeJS.ProcessEnv;
  random?: (n: number) => Buffer;
}

const has = (env: NodeJS.ProcessEnv, k: string): boolean => env[k] !== undefined && env[k] !== "";

/**
 * `ABCD-EFGH-JKMN` — exactly a Huddle code (`huddles.ts` newCode: no look-alikes,
 * already grouped). ⚠ Do not regroup it: it arrives with its hyphens.
 */
export function newHostCode(random: (n: number) => Buffer = randomBytes): string {
  return newCode(random);
}

/** 256 bits, URL-safe — pasted into `/admin`, never typed. */
export function newAdminToken(random: (n: number) => Buffer = randomBytes): string {
  return random(32).toString("base64url");
}

/** Where the data lives: the setting if absolute, else relative to the PACKAGE. */
function dataDirFor(env: NodeJS.ProcessEnv, bundleDir: string): string {
  const raw = env.AMED_DATA_DIR;
  if (!raw) return join(bundleDir, "data");
  return isAbsolute(raw) ? raw : resolve(bundleDir, raw);
}

/**
 * Set `KEY=value` in env-file text: replace the first uncommented `KEY=` line, or
 * append one. Values we generate are `[A-Za-z0-9_-]`, so they need no quoting.
 */
function setLine(text: string, key: string, value: string): string {
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(text)) return text.replace(re, `${key}=${value}`);
  return `${text.replace(/\n?$/, "\n")}${key}=${value}\n`;
}

const FALLBACK_TEMPLATE = "# Amalgative Server settings. See server.env.example in the download for every option.\nAMED_ADMIN_TOKEN=\nAMED_HOST_CODE=\n";

export function prepareLaunch(opts: PrepareOptions): LaunchPlan {
  const random = opts.random ?? randomBytes;
  const outer = opts.env;

  /* The data directory has to be known before the file is read in the Docker layout,
     where the file lives IN it — so there it comes from the environment alone (the
     image sets AMED_DATA_DIR=/data). In the zip it may come from the file too. */
  const settingsFile =
    opts.build.layout === "docker" ? join(dataDirFor(outer, opts.bundleDir), SETTINGS_FILE) : join(opts.bundleDir, SETTINGS_FILE);

  let firstRun = false;
  let newAdmin: string | undefined;
  if (!existsSync(settingsFile)) {
    const templatePath = join(opts.bundleDir, SETTINGS_TEMPLATE);
    let text = existsSync(templatePath) ? readFileSync(templatePath, "utf8") : FALLBACK_TEMPLATE;
    /* ⚠ Generate only what the environment does not already supply. A compose file that
       sets AMED_ADMIN_TOKEN must not be shadowed by a second, printed, token nobody uses. */
    if (!has(outer, "AMED_ADMIN_TOKEN")) {
      newAdmin = newAdminToken(random);
      text = setLine(text, "AMED_ADMIN_TOKEN", newAdmin);
    }
    if (!has(outer, "AMED_HOST_CODE")) text = setLine(text, "AMED_HOST_CODE", newHostCode(random));
    mkdirSync(dirname(settingsFile), { recursive: true });
    /* `wx`: never overwrite. Two launches racing must not each mint a token and leave
       the one that was printed out of the file. `0o600`: the admin token is in it. */
    writeFileSync(settingsFile, text, { flag: "wx", mode: 0o600 });
    firstRun = true;
  }

  const fromFile = parseEnv(readFileSync(settingsFile, "utf8"));
  const env: NodeJS.ProcessEnv = { ...outer };
  for (const [k, v] of Object.entries(fromFile)) if (!has(outer, k)) env[k] = v;

  const dataDir = dataDirFor(env, opts.bundleDir);
  env.AMED_DATA_DIR = dataDir;
  return { env, settingsFile, dataDir, firstRun, ...(newAdmin !== undefined ? { newAdminToken: newAdmin } : {}) };
}

/** This machine's non-internal IPv4 addresses — what a colleague on the LAN types. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }
  return out;
}

export interface BannerInput {
  plan: LaunchPlan;
  layout: PackagedBuild["layout"];
  version: string;
  /** The licence line (`betaStatusLine`) — the date this build stops. */
  licence: string | null;
  port: number;
  tls: boolean;
  /** The host setting it listens on; `0.0.0.0` means every address. */
  bindHost: string;
  hostCode: string;
  adminEnabled: boolean;
  addresses?: string[];
}

/** The start-up banner. ⚠ Takes the admin token ONLY via `plan.newAdminToken`. */
export function launchBanner(b: BannerInput): string {
  const scheme = b.tls ? "https" : "http";
  const everywhere = b.bindHost === "0.0.0.0" || b.bindHost === "::";
  /* Inside a container the interfaces are the container's, which nobody can reach —
     so the Docker banner names the port and leaves the address to the operator. */
  const hosts =
    b.layout === "docker" ? ["<this machine's address>"] : everywhere ? [...(b.addresses ?? lanAddresses()), "localhost"] : [b.bindHost];
  const L: string[] = [];
  L.push("", `Amalgative Server ${b.version} is running.`);
  if (b.licence) L.push(`  ${b.licence}`);
  L.push("", "  In Redline, use this server address (Start Huddle / Join Huddle):");
  for (const h of hosts) L.push(`    ${h}:${b.port}`);
  L.push("", "  Admin console:");
  L.push(`    ${scheme}://${hosts[0]}:${b.port}/admin`);
  L.push("");
  L.push(b.hostCode ? `  Host code (lets people create Huddles): ${b.hostCode}` : "  No host code is set, so only the admin can create Huddles.");
  if (b.plan.newAdminToken) {
    L.push(
      "",
      "  FIRST RUN — admin token (paste it into the admin console):",
      `    ${b.plan.newAdminToken}`,
      "  This is the only time it is shown. It is saved in:",
      `    ${b.plan.settingsFile}`,
    );
  } else if (b.adminEnabled) {
    L.push(`  The admin token is in ${b.plan.settingsFile}`);
  } else {
    L.push("  The admin console is OFF: AMED_ADMIN_TOKEN is empty.");
  }
  L.push("", `  Settings: ${b.plan.settingsFile}`, `  Data:     ${b.plan.dataDir}`, "", "  Press Ctrl+C to stop.", "");
  return L.join("\n");
}
