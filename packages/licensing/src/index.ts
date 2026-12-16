/**
 * @amalgative/licensing — signed entitlement keys + the gates the servers use to
 * enforce the business model (free trial → $50 license → hosted seats). Billing
 * (Stripe) is stubbed behind a typed seam.
 */
export * from "./entitlement.ts";
export * from "./keys.ts";
export * from "./gates.ts";
export * from "./ticket.ts";
export * as billing from "./billing/stripe.ts";
