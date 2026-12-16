/** Control-plane config from env. */
export interface ControlPlaneConfig {
  host: string;
  port: number;
  /** HMAC secret shared with session-servers to sign connect tickets. */
  ticketSecret: string;
  /** Ticket lifetime (ms). */
  ticketTtlMs: number;
  /** For a single-node local run: seed the pool with one session-server URL. */
  seedSessionUrl: string | undefined;
  /** Stripe webhook secret (stub). */
  stripeWebhookSecret: string;
  /** PEM public key to verify license keys the client submits (optional). */
  licensePubKey: string | undefined;
  /** Base URL the "Buy license" button sends users to (checkout). */
  checkoutBaseUrl: string;
  /** Bearer token for the operator console (/console). Empty disables it. */
  operatorToken: string;
  /**
   * Postgres for the workspace permission model — `amalgative_manage` D15(i).
   *
   * ⚠ **Empty means the control plane resolves NO role from a model**, and falls
   * back to the role its (authenticated) caller requested. That is the documented
   * fallback in `/rooms/:room/route`, not an outage — but it does mean §2.8 is only
   * half-closed on a deployment that leaves this unset, so it is worth setting.
   *
   * ⚠ The same database as the session servers'. The model is one workspace-level
   * fact and two stores would be two answers.
   */
  databaseUrl: string;
}

function num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v ? n : dflt;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ControlPlaneConfig {
  return {
    host: env.AMED_CP_HOST ?? "0.0.0.0",
    port: num(env.AMED_CP_PORT, 8080),
    ticketSecret: env.AMED_TICKET_SECRET ?? "dev-ticket-secret",
    ticketTtlMs: num(env.AMED_TICKET_TTL_MS, 60_000),
    seedSessionUrl: env.AMED_SESSION_PUBLIC_URL,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "",
    licensePubKey: env.AMED_LICENSE_PUBKEY?.replace(/\\n/g, "\n"),
    checkoutBaseUrl: env.AMED_CHECKOUT_URL ?? "https://amalgative.com/buy",
    operatorToken: env.AMED_OPERATOR_TOKEN ?? "",
    databaseUrl: env.DATABASE_URL ?? "",
  };
}
