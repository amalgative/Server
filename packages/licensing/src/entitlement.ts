/**
 * Entitlement model + the product/price catalog. This is the single source of
 * truth for what each tier costs and unlocks — the servers gate on the tiers
 * here, and the (stubbed) billing layer maps Stripe products onto them.
 *
 * Business model (see ../../../ROADMAP.md "Collaboration & Hosting"):
 *   - trial       : unlimited free local editor. Cannot host or join a server.
 *   - license     : $50 one-time. Unlocks online services + the right to RUN the
 *                   self-hosted server and CONNECT to Amalgative Cloud.
 *   - hosted-seat : per-user add-on to have Amalgative host for you —
 *                   $10 / user / month  OR  $100 / user / year. Carries an `exp`.
 */

export type Tier = "trial" | "license" | "hosted-seat";

/**
 * Ownership class (Sublime-style, see docs/LICENSING.md). A `license` can be
 * held personally (perpetual, updates for a window) or by a business (tied to a
 * subscription, seats reallocatable). Absent = "personal" for back-compat.
 */
export type LicenseClass = "personal" | "business";

/** How long a perpetual `license` receives updates before an upgrade is needed. */
export const UPDATE_WINDOW_MS = 2 * 365 * 24 * 60 * 60 * 1000; // ~2 years

/** Prices in USD cents (avoid float money). */
export const PRICES = {
  /** $50 one-time perpetual license. */
  license: 5000,
  /** $10 per user / month (hosted). */
  hostedMonthly: 1000,
  /** $100 per user / year (hosted) — two months free vs monthly. */
  hostedYearly: 10000,
} as const;

/** Stripe price lookup keys → tier. Wired for real in billing/stripe.ts (TODO). */
export const STRIPE_PRICE_MAP: Record<string, Tier> = {
  amed_license_onetime: "license",
  amed_hosted_monthly: "hosted-seat",
  amed_hosted_yearly: "hosted-seat",
};

export interface Entitlement {
  tier: Tier;
  /** Paid seat count (hosted-seat subscriptions); 1 for a single license. */
  seats: number;
  /** Who it's for — email / org id. */
  subject: string;
  /** Expiry epoch ms, or null for perpetual (trial/license). */
  exp: number | null;
  /** Issue epoch ms. */
  iat: number;
  /** Issuer id (e.g. "amalgative"). */
  iss: string;
  // ── Optional (Sublime-style) fields — absent on older keys, see docs/LICENSING.md
  /** Named individual the key is registered to (keys always carry a name). */
  holder?: string;
  /** personal (perpetual) vs business (subscription). Absent = personal. */
  licenseClass?: LicenseClass;
  /** For a perpetual license: newest release date (epoch ms) it may run.
   *  Absent = derive iat + UPDATE_WINDOW_MS; null = unlimited updates. */
  updatesUntil?: number | null;
}

// ── Plans & quotas ───────────────────────────────────────────────────────────

const GB = 1024 * 1024 * 1024;

/** What a tier includes beyond price — the limits shown to + enforced on users. */
export interface Plan {
  tier: Tier;
  /** Storage granted per paid seat (bytes). Total = perSeat × seats. */
  storageBytesPerSeat: number;
}

export const PLANS: Record<Tier, Plan> = {
  trial: { tier: "trial", storageBytesPerSeat: 0.5 * GB },
  license: { tier: "license", storageBytesPerSeat: 2 * GB },
  // $10/user/mo → 5 GB per user (tune freely — single source of truth).
  "hosted-seat": { tier: "hosted-seat", storageBytesPerSeat: 5 * GB },
};

/** Total storage a tenant is entitled to (bytes) at its tier + seat count. */
export function storageLimitBytes(tier: Tier, seats: number): number {
  return PLANS[tier].storageBytesPerSeat * Math.max(1, seats);
}

export interface QuotaStatus {
  usedBytes: number;
  limitBytes: number;
  /** 0..1 (may exceed 1 if over). */
  fraction: number;
  /** true once usage hits/exceeds the limit — block new uploads. */
  overLimit: boolean;
  /** true at ≥80% — surface an "upgrade soon" nudge. */
  warn: boolean;
}

export function quotaStatus(usedBytes: number, limitBytes: number): QuotaStatus {
  const fraction = limitBytes > 0 ? usedBytes / limitBytes : 1;
  return { usedBytes, limitBytes, fraction, overLimit: usedBytes >= limitBytes, warn: fraction >= 0.8 };
}

/** Would storing `addBytes` more stay within the limit? */
export function canStore(usedBytes: number, addBytes: number, limitBytes: number): boolean {
  return usedBytes + addBytes <= limitBytes;
}

/** Tiers that may run the self-hosted server or connect to the cloud. */
export const ONLINE_TIERS: ReadonlySet<Tier> = new Set<Tier>(["license", "hosted-seat"]);

/** Is this entitlement currently valid (tier online + not expired)? */
export function isActive(e: Entitlement, now = Date.now()): boolean {
  if (!ONLINE_TIERS.has(e.tier)) return false;
  if (e.exp !== null && e.exp <= now) return false;
  return true;
}

/** The last release date a perpetual license may run (null = unlimited). */
export function updateHorizon(e: Entitlement): number | null {
  if (e.updatesUntil !== undefined) return e.updatesUntil;
  return e.iat + UPDATE_WINDOW_MS;
}

/**
 * May this entitlement run a build released at `releaseEpochMs`? Business
 * subscriptions: yes while active. Personal perpetual: yes if the build shipped
 * within the update window (older keys still run forever, just not NEW builds).
 * This is the "2 years of updates, license never expires" policy.
 */
export function entitledToVersion(e: Entitlement, releaseEpochMs: number, now = Date.now()): boolean {
  if (e.tier === "hosted-seat" || e.licenseClass === "business") return isActive(e, now);
  if (e.tier !== "license") return false;
  const horizon = updateHorizon(e);
  return horizon === null || releaseEpochMs <= horizon;
}
