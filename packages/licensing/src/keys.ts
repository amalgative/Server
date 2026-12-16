/**
 * Signed license keys — ed25519 over a compact JSON payload.
 *
 *   key = "AMED1." + base64url(payloadJSON) + "." + base64url(signature)
 *
 * We (Amalgative) hold the ed25519 PRIVATE key and `mint()` keys with it (see
 * cli.ts). Every server ships the PUBLIC key and `verify()`s offline — no
 * license server to call, no phone-home, works air-gapped. A tampered payload
 * or a key signed by anyone else fails verification.
 *
 * The keypair lives outside the repo (keys/, gitignored). For local dev a
 * throwaway pair is generated on demand by `devKeyPair()`.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify as edVerify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Entitlement, Tier, LicenseClass } from "./entitlement.ts";

const PREFIX = "AMED1";

export interface VerifyResult {
  ok: boolean;
  entitlement?: Entitlement;
  reason?: string;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}
function fromB64url(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

/** Payload fields a minted key carries (compact keys to keep the string short). */
interface Payload {
  t: Tier;
  s: number; // seats
  sub: string;
  exp: number | null;
  iat: number;
  iss: string;
  h?: string; // holder (named individual)
  c?: LicenseClass; // license class
  u?: number | null; // updatesUntil
}

/** Mint a signed key. `privateKey` is a PEM string or KeyObject (our secret). */
export function mint(
  ent: Omit<Entitlement, "iat"> & { iat?: number },
  privateKey: string | KeyObject,
): string {
  const payload: Payload = {
    t: ent.tier,
    s: ent.seats,
    sub: ent.subject,
    exp: ent.exp,
    iat: ent.iat ?? Date.now(),
    iss: ent.iss,
  };
  if (ent.holder !== undefined) payload.h = ent.holder;
  if (ent.licenseClass !== undefined) payload.c = ent.licenseClass;
  if (ent.updatesUntil !== undefined) payload.u = ent.updatesUntil;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const sig = sign(null, body, key); // ed25519: algorithm is implied by the key
  return `${PREFIX}.${b64url(body)}.${b64url(sig)}`;
}

/** Verify a key against the public key (PEM string or KeyObject). Never throws. */
export function verify(key: string, publicKey: string | KeyObject): VerifyResult {
  const parts = key.trim().split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) {
    return { ok: false, reason: "malformed key" };
  }
  let body: Buffer;
  let sig: Buffer;
  try {
    body = fromB64url(parts[1]!);
    sig = fromB64url(parts[2]!);
  } catch {
    return { ok: false, reason: "bad encoding" };
  }
  const pub = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  let good = false;
  try {
    good = edVerify(null, body, pub, sig);
  } catch {
    return { ok: false, reason: "verify error" };
  }
  if (!good) return { ok: false, reason: "bad signature" };
  let p: Payload;
  try {
    p = JSON.parse(body.toString("utf8"));
  } catch {
    return { ok: false, reason: "bad payload" };
  }
  const entitlement: Entitlement = {
    tier: p.t,
    seats: p.s,
    subject: p.sub,
    exp: p.exp,
    iat: p.iat,
    iss: p.iss,
  };
  if (p.h !== undefined) entitlement.holder = p.h;
  if (p.c !== undefined) entitlement.licenseClass = p.c;
  if (p.u !== undefined) entitlement.updatesUntil = p.u;
  return { ok: true, entitlement };
}

/** Generate an ed25519 keypair as PEM (for `license keygen` / dev). */
export function generateKeyPairPem(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey, privateKey };
}

let _devPair: { publicKey: KeyObject; privateKey: KeyObject } | null = null;
/** A process-lifetime throwaway keypair for tests / local dev. */
export function devKeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
  if (_devPair) return _devPair;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  _devPair = { publicKey, privateKey };
  return _devPair;
}
