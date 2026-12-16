#!/usr/bin/env node
/**
 * License key admin CLI (Amalgative-internal).
 *
 *   node src/cli.ts keygen                       → prints a fresh ed25519 keypair (PEM)
 *   node src/cli.ts mint  --tier license --sub me@x.com [--seats 1] [--days N]
 *                         [--holder "Ada Lovelace"] [--class personal|business]
 *                         [--updates-days N] --priv keys/priv.pem
 *   node src/cli.ts inspect <KEY> --pub keys/pub.pem
 *
 * Private keys never leave our hands; every server only needs the PUBLIC key.
 */
import { readFileSync } from "node:fs";
import { generateKeyPairPem, mint, verify } from "./keys.ts";
import type { Tier, LicenseClass } from "./entitlement.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const cmd = process.argv[2];

if (cmd === "keygen") {
  const { publicKey, privateKey } = generateKeyPairPem();
  process.stdout.write(`# PUBLIC KEY (ship in AMED_LICENSE_PUBKEY)\n${publicKey}\n`);
  process.stdout.write(`# PRIVATE KEY (keep secret — keys/, gitignored)\n${privateKey}\n`);
} else if (cmd === "mint") {
  const tier = (arg("tier") ?? "license") as Tier;
  const sub = arg("sub") ?? "unknown";
  const seats = Number(arg("seats") ?? "1");
  const days = arg("days");
  const privPath = arg("priv");
  if (!privPath) {
    console.error("mint: --priv <path-to-private-key.pem> is required");
    process.exit(1);
  }
  const exp = days ? Date.now() + Number(days) * 86_400_000 : null;
  const holder = arg("holder");
  const licenseClass = arg("class") as LicenseClass | undefined;
  const updatesDays = arg("updates-days");
  const updatesUntil = updatesDays ? Date.now() + Number(updatesDays) * 86_400_000 : undefined;
  const key = mint(
    {
      tier,
      seats,
      subject: sub,
      exp,
      iss: "amalgative",
      ...(holder ? { holder } : {}),
      ...(licenseClass ? { licenseClass } : {}),
      ...(updatesUntil !== undefined ? { updatesUntil } : {}),
    },
    readFileSync(privPath, "utf8"),
  );
  process.stdout.write(key + "\n");
} else if (cmd === "inspect") {
  const key = process.argv[3];
  const pubPath = arg("pub");
  if (!key || !pubPath) {
    console.error("inspect: usage: inspect <KEY> --pub <path>");
    process.exit(1);
  }
  const res = verify(key, readFileSync(pubPath, "utf8"));
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
} else {
  console.error("usage: cli.ts <keygen|mint|inspect> …");
  process.exit(1);
}
