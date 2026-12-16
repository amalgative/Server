/** Session-server config from env. */
export interface SessionConfig {
  host: string;
  port: number;
  /** URL the control-plane hands to clients for THIS node (its public address). */
  publicUrl: string;
  /** HMAC secret shared with the control-plane to verify connect tickets. */
  ticketSecret: string;
  /** Control-plane base URL to heartbeat to (empty = don't register). */
  controlPlaneUrl: string;
  heartbeatMs: number;
  /** Cloud storage. When DATABASE_URL is unset we run with in-memory fakes. */
  databaseUrl: string;
  redisUrl: string;
  s3Bucket: string;
  s3Endpoint: string;
  maxMembersPerRoom: number;
}

function num(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && v ? n : dflt;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SessionConfig {
  const port = num(env.AMED_SESSION_PORT, 8790);
  return {
    host: env.AMED_SESSION_HOST ?? "0.0.0.0",
    port,
    publicUrl: env.AMED_SESSION_PUBLIC_URL ?? `ws://127.0.0.1:${port}`,
    ticketSecret: env.AMED_TICKET_SECRET ?? "dev-ticket-secret",
    controlPlaneUrl: env.AMED_CP_URL ?? "",
    heartbeatMs: num(env.AMED_HEARTBEAT_MS, 10_000),
    databaseUrl: env.DATABASE_URL ?? "",
    redisUrl: env.REDIS_URL ?? "",
    s3Bucket: env.S3_BUCKET ?? "amed-collab",
    s3Endpoint: env.S3_ENDPOINT ?? "",
    maxMembersPerRoom: num(env.AMED_MAX_MEMBERS, 50),
  };
}

/** True when we should fall back to in-memory fake infra (local smoke / dev). */
export function usesFakes(config: SessionConfig): boolean {
  return config.databaseUrl === "";
}
