/**
 * Connect tickets — short-lived, HMAC-signed grants the cloud control-plane
 * issues after it has checked a user's entitlement + tenant seat allowance. The
 * session-server verifies the ticket instead of re-doing auth, so the hot path
 * (joining a room) never touches the tenant DB. Symmetric HMAC (shared secret
 * between CP + session-servers) is enough here — tickets are internal and expire
 * in seconds/minutes.
 *
 *   ticket = base64url(claimsJSON) + "." + base64url(HMAC-SHA256(claims))
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { WireRole } from "@amalgative/protocol";

export interface TicketClaims {
  room: string;
  tenantId: string;
  /** Stable per-user seat key (the seat the meter counts). */
  seatKey: string;
  /** Paid seat cap for the tenant (carried so the session-server can meter). */
  seats: number;
  /** Expiry epoch ms. */
  exp: number;
  /**
   * This holder's room role — what decides whether they cost a seat.
   *
   * ⚠ **`amalgative_manage` §16.4: metering counts members holding Editor rights
   * or above.** §14.3 promises viewers and commenters are free, because "charging
   * for the people who only read the thing is how these products end up with three
   * users and a monthly PDF" — and §14.2's whole mechanism is twenty
   * subcontractors updating a programme none of them is licensed for.
   *
   * ⚠ **The WIRE's four roles, not Manage's six.** Manage down-maps before
   * anything leaves it (`serverRole`), and re-deriving six here would let a server
   * hold a permission distinction the client never sent.
   *
   * ⚠ **Optional, and absent means METERED.** A control plane that predates this
   * field mints tickets for connections that were all metered, so treating absent
   * as free would silently stop charging existing tenants on upgrade. Absent
   * therefore preserves today's behaviour exactly, and the free-viewer promise
   * arrives only once the control plane starts saying who is a viewer.
   */
  role?: WireRole;
  /**
   * Who this ticket is for — the identity the control plane AUTHENTICATED.
   *
   * ⚠ **It is here so the session server can resolve this reader's `Grant`
   * without a second round trip**, and it is only worth anything because the
   * ticket is signed: the identity in it is one the control plane vouched for,
   * not one a client typed. That is the whole of `docs/hosting.md` §2.8's fix —
   * `/rooms/:room/route` became server-to-server, so a caller can no longer name
   * a role OR an identity that is not theirs to name.
   *
   * ⚠ **Optional, and absent means no grant can be resolved**, which resolves to
   * `DENY_ALL` — the safe direction. A control plane that predates this field
   * mints tickets that see nothing rather than tickets that see everything.
   */
  identity?: string;
}

export function issueTicket(secret: string, claims: TicketClaims): string {
  const body = Buffer.from(JSON.stringify(claims), "utf8");
  const sig = createHmac("sha256", secret).update(body).digest();
  return `${body.toString("base64url")}.${sig.toString("base64url")}`;
}

export interface TicketResult {
  ok: boolean;
  claims?: TicketClaims;
  reason?: string;
}

export function verifyTicket(secret: string, token: string, now = Date.now()): TicketResult {
  const dot = token.indexOf(".");
  if (dot < 0) return { ok: false, reason: "malformed ticket" };
  let body: Buffer;
  let sig: Buffer;
  try {
    body = Buffer.from(token.slice(0, dot), "base64url");
    sig = Buffer.from(token.slice(dot + 1), "base64url");
  } catch {
    return { ok: false, reason: "bad encoding" };
  }
  const expected = createHmac("sha256", secret).update(body).digest();
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) {
    return { ok: false, reason: "bad signature" };
  }
  let claims: TicketClaims;
  try {
    claims = JSON.parse(body.toString("utf8"));
  } catch {
    return { ok: false, reason: "bad claims" };
  }
  if (claims.exp <= now) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}
