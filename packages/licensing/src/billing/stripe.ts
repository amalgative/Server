/**
 * Billing seam — STUBBED. No live Stripe calls, no secret keys required to run.
 * This is the shape the real integration drops into: typed webhook handlers that
 * translate Stripe subscription lifecycle events into entitlement changes, and a
 * tiny local store standing in for the tenant/entitlement DB.
 *
 * TODO(stripe): replace `verifySignature` with `stripe.webhooks.constructEvent`,
 * back `EntitlementStore` with Postgres (see @amalgative/storage cloud adapter),
 * and, on `checkout.session.completed` for the one-time $50 price, MINT a
 * `license` key (keys.ts `mint`) and email it to the buyer.
 *
 * Product/price mapping (STRIPE_PRICE_MAP in ../entitlement.ts):
 *   amed_license_onetime  → $50 one-time      → tier "license"      (perpetual)
 *   amed_hosted_monthly   → $10 / user / mo    → tier "hosted-seat"  (exp = period end)
 *   amed_hosted_yearly    → $100 / user / yr   → tier "hosted-seat"  (exp = period end)
 */
import { STRIPE_PRICE_MAP, type Entitlement, type Tier } from "../entitlement.ts";

/** The subset of a Stripe event we act on (real events carry much more). */
export interface StripeEventLike {
  id: string;
  type:
    | "checkout.session.completed"
    | "customer.subscription.updated"
    | "customer.subscription.deleted";
  data: {
    object: {
      customer: string;
      /** stripe price lookup_key(s) on the line items / subscription. */
      priceKey: string;
      /** seats = subscription quantity. */
      quantity?: number;
      /** current period end (epoch seconds) for subscriptions. */
      currentPeriodEnd?: number;
      /** buyer email / org id → our `subject`. */
      subject: string;
    };
  };
}

/** In-memory entitlement store (stand-in for the tenant DB). */
export class EntitlementStore {
  private readonly byCustomer = new Map<string, Entitlement>();
  get(customer: string): Entitlement | undefined {
    return this.byCustomer.get(customer);
  }
  set(customer: string, e: Entitlement): void {
    this.byCustomer.set(customer, e);
  }
  delete(customer: string): void {
    this.byCustomer.delete(customer);
  }
}

/**
 * STUB signature check. Real impl verifies the `Stripe-Signature` header with the
 * webhook secret. Here we only require a non-empty signature so the wiring is
 * exercised end-to-end in tests without a Stripe account.
 */
export function verifySignature(rawBody: string, signature: string | undefined): boolean {
  // TODO(stripe): return stripe.webhooks.constructEvent(rawBody, signature, secret) != null
  return typeof signature === "string" && signature.length > 0 && rawBody.length > 0;
}

/** Apply a (already signature-verified) event to the entitlement store. */
export function applyEvent(store: EntitlementStore, evt: StripeEventLike, now = Date.now()): Entitlement | null {
  const o = evt.data.object;
  const tier: Tier | undefined = STRIPE_PRICE_MAP[o.priceKey];
  if (!tier) return null;

  if (evt.type === "customer.subscription.deleted") {
    store.delete(o.customer);
    return null;
  }

  const exp =
    tier === "hosted-seat" && o.currentPeriodEnd ? o.currentPeriodEnd * 1000 : null;
  const ent: Entitlement = {
    tier,
    seats: o.quantity ?? 1,
    subject: o.subject,
    exp,
    iat: now,
    iss: "amalgative",
  };
  store.set(o.customer, ent);
  return ent;
}
