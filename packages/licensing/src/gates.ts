/**
 * Entitlement gates the servers call.
 *
 *  - `verifyServerLicense` — the self-hosted server verifies ITS OWN license at
 *    boot (the host's $50 key, from AMED_LICENSE_KEY). A trial/invalid/expired
 *    key means the server refuses to host. Connecting clients then present a
 *    room CODE (a shared secret), not their own license — see checkRoomCode.
 *
 *  - `SeatMeter` — the cloud meters CONCURRENT seats per tenant against the paid
 *    seat count on their subscription. The (N+1)th connection over the cap is
 *    rejected with `seat_limit`. This is what turns "$10/user/month" into an
 *    enforced ceiling.
 *
 *  - `metersASeat` — WHO counts. `amalgative_manage` §16.4: Editor rights or
 *    above. Viewers and commenters are free, and that is load-bearing rather than
 *    generous — see the function.
 */
import { createPublicKey, timingSafeEqual } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canWrite, type WireRole } from "@amalgative/protocol";
import { verify } from "./keys.ts";
import { isActive, type Entitlement } from "./entitlement.ts";

/**
 * Resolve the public verification key: env `AMED_LICENSE_PUBKEY` (PEM, possibly
 * `\n`-escaped) wins; otherwise the caller must pass one (dev passes the
 * devKeyPair public key). Throws if neither is available.
 */
export function resolvePublicKey(explicit?: string | KeyObject): KeyObject {
  if (explicit) return typeof explicit === "string" ? createPublicKey(explicit) : explicit;
  const env = process.env.AMED_LICENSE_PUBKEY;
  if (env) return createPublicKey(env.replace(/\\n/g, "\n"));
  throw new Error("no license public key (set AMED_LICENSE_PUBKEY or pass one)");
}

export interface LicenseCheck {
  ok: boolean;
  entitlement?: Entitlement;
  reason?: string;
}

/** Verify a server/host license key is present, authentic, online-tier + unexpired. */
export function verifyServerLicense(
  key: string | undefined,
  publicKey: string | KeyObject,
  now = Date.now(),
): LicenseCheck {
  if (!key) return { ok: false, reason: "no license key configured" };
  const res = verify(key, publicKey);
  if (!res.ok || !res.entitlement) return { ok: false, reason: res.reason ?? "invalid" };
  if (!isActive(res.entitlement, now)) {
    return { ok: false, reason: `entitlement not active (tier=${res.entitlement.tier})`, entitlement: res.entitlement };
  }
  return { ok: true, entitlement: res.entitlement };
}

/** Constant-time room-code compare (self-hosted join gate). */
export function checkRoomCode(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Does this room role cost a seat? — `amalgative_manage` `spec.md` §16.4.
 *
 * ⚠ **"Metering counts members holding Editor rights or above."** §14.3 promises
 * viewers and commenters are free, and that is not generosity: §14.2's mechanism is
 * twenty subcontractors updating a programme none of them is licensed for, and
 * §14.3 says charging "for the people who only read the thing is how these products
 * end up with three users and a monthly PDF". A meter that counted anyone who opened
 * a dashboard would delete both features from the product without anybody editing
 * the spec.
 *
 * ⚠ **Absent means METERED.** A control plane that predates the `role` claim mints
 * tickets for connections that were all metered, so reading absent as "free" would
 * silently stop charging existing tenants the moment this shipped. Absent preserves
 * today's behaviour exactly; the promise arrives when the control plane starts
 * saying who is a viewer.
 *
 * ⚠ **Delegates to `canWrite` rather than re-listing the roles.** A second copy of
 * "who is an editor" is how a server ends up disagreeing with itself about a
 * permission — the same argument `sync-core`'s `roleMayWrite` makes.
 */
export function metersASeat(role: WireRole | undefined): boolean {
  return role === undefined || canWrite(role);
}

/**
 * Concurrent-seat meter for the cloud. One instance per process (backed by
 * Redis in production for cross-replica truth — this in-memory version is the
 * interface + the single-node path). `capacityOf(tenant)` returns the paid seat
 * count from the subscription store.
 *
 * ⚠ **A seat is REFERENCE-COUNTED per connection, not a bare set membership.** One
 * person legitimately holds several connections at once — two browser tabs, a
 * desktop app and a phone on site, or one room per sheet — and they are one seat.
 * Before this was counted, `acquire` was idempotent while `release` deleted
 * unconditionally, so closing the *second* tab freed a seat the first was still
 * using: `inUse` under-reported, and the tenant could then exceed its paid cap by
 * one connection per person doing something entirely ordinary. The old test
 * acquired twice and released once and passed, because it never opened two
 * connections for one user.
 */
export class SeatMeter {
  /** tenantId → seatKey → how many live connections hold it. */
  private readonly active = new Map<string, Map<string, number>>();
  private readonly capacityOf: (tenantId: string) => number;

  constructor(capacityOf: (tenantId: string) => number) {
    this.capacityOf = capacityOf;
  }

  /** Try to claim a seat. Returns false if the tenant is at its paid cap. */
  acquire(tenantId: string, seatKey: string): boolean {
    let seats = this.active.get(tenantId);
    if (!seats) {
      seats = new Map();
      this.active.set(tenantId, seats);
    }
    const held = seats.get(seatKey);
    if (held !== undefined) {
      // Reconnect or a second device — the same seat, one more holder of it.
      seats.set(seatKey, held + 1);
      return true;
    }
    if (seats.size >= this.capacityOf(tenantId)) return false;
    seats.set(seatKey, 1);
    return true;
  }

  /**
   * Give up one connection's hold on a seat.
   *
   * ⚠ **Call it once per successful `acquire`, and never otherwise.** A release
   * without a matching acquire would decrement somebody's live seat — which is why
   * the session-server registers `onClose` only when it actually claimed one.
   */
  release(tenantId: string, seatKey: string): void {
    const seats = this.active.get(tenantId);
    if (!seats) return;
    const held = seats.get(seatKey);
    if (held === undefined) return;
    if (held > 1) {
      seats.set(seatKey, held - 1);
      return;
    }
    seats.delete(seatKey);
    if (seats.size === 0) this.active.delete(tenantId);
  }

  /** Seats occupied — people, not connections. */
  inUse(tenantId: string): number {
    return this.active.get(tenantId)?.size ?? 0;
  }
}
