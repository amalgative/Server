/**
 * Operational hardening helpers (Milestone / Track 2):
 * - Structured JSON or text log emitter
 * - Scheduled SQLite hot backups with rotation (`VACUUM INTO`)
 * - Prometheus metrics text renderer (`GET /metrics`)
 * - On-demand latest-release version checker (`GET /admin/update-check`)
 */

import { mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { SqliteStore } from "@amalgative/storage";

export function logLine(
  format: "text" | "json",
  level: "info" | "warn" | "error",
  service: string,
  msg: string,
  fields: Record<string, unknown> = {},
): void {
  if (format === "json") {
    console.error(JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...fields }));
    return;
  }
  console.error(`[${service}] ${msg}`);
}

const BACKUP_PREFIX = "amalgative-auto-";
const BACKUP_SUFFIX = ".sqlite";

export function runScheduledBackup(
  store: SqliteStore,
  dataDir: string,
  keep: number,
  nowMs = Date.now(),
): { path: string; pruned: number } {
  const dir = join(dataDir, "backups");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19);
  let target = join(dir, `${BACKUP_PREFIX}${stamp}${BACKUP_SUFFIX}`);
  let seq = 1;
  while (true) {
    try {
      statSync(target);
      target = join(dir, `${BACKUP_PREFIX}${stamp}-${seq++}${BACKUP_SUFFIX}`);
    } catch {
      break;
    }
  }
  store.backupTo(target);

  const keepLimit = Math.max(1, Math.min(365, Math.floor(keep)));
  const files = readdirSync(dir)
    .filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith(BACKUP_SUFFIX))
    .map((name) => {
      const full = join(dir, name);
      return { name, full, mtimeMs: statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));

  let pruned = 0;
  for (const f of files.slice(keepLimit)) {
    try {
      unlinkSync(f.full);
      pruned++;
    } catch {
      /* ignore */
    }
  }
  return { path: target, pruned };
}

export interface MetricsSnapshot {
  version: string;
  uptimeSeconds: number;
  roomsActive: number;
  clientsConnected: number;
  storageDbBytes: number;
  storageTotalBytes: number;
  httpRequestsTotal: number;
  webhooksConfigured: number;
  authSessionsActive: number;
}

export function formatPrometheusMetrics(s: MetricsSnapshot): string {
  const ver = s.version.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return [
    "# HELP amalgative_up Server health indicator (1 = up).",
    "# TYPE amalgative_up gauge",
    `amalgative_up{version="${ver}"} 1`,
    "# HELP amalgative_uptime_seconds Process uptime in seconds.",
    "# TYPE amalgative_uptime_seconds gauge",
    `amalgative_uptime_seconds ${Math.max(0, Math.floor(s.uptimeSeconds))}`,
    "# HELP amalgative_rooms_active Active in-memory collaboration rooms.",
    "# TYPE amalgative_rooms_active gauge",
    `amalgative_rooms_active ${s.roomsActive}`,
    "# HELP amalgative_clients_connected Connected WebSocket clients across all rooms.",
    "# TYPE amalgative_clients_connected gauge",
    `amalgative_clients_connected ${s.clientsConnected}`,
    "# HELP amalgative_storage_db_bytes SQLite database bytes (rooms.db + WAL/SHM).",
    "# TYPE amalgative_storage_db_bytes gauge",
    `amalgative_storage_db_bytes ${s.storageDbBytes}`,
    "# HELP amalgative_storage_total_bytes Total data directory bytes.",
    "# TYPE amalgative_storage_total_bytes gauge",
    `amalgative_storage_total_bytes ${s.storageTotalBytes}`,
    "# HELP amalgative_http_requests_total Total HTTP requests handled since start.",
    "# TYPE amalgative_http_requests_total counter",
    `amalgative_http_requests_total ${s.httpRequestsTotal}`,
    "# HELP amalgative_webhooks_configured Enabled outbound webhooks.",
    "# TYPE amalgative_webhooks_configured gauge",
    `amalgative_webhooks_configured ${s.webhooksConfigured}`,
    "# HELP amalgative_auth_sessions_active Active non-revoked, non-expired identity sessions.",
    "# TYPE amalgative_auth_sessions_active gauge",
    `amalgative_auth_sessions_active ${s.authSessionsActive}`,
    "",
  ].join("\n");
}

function cmpSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const LATEST_JSON_URL = "https://github.com/amalgative/Server/releases/latest/download/latest.json";

export async function checkLatestRelease(
  currentVersion: string,
  fetchFn: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  currentVersion: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  releaseUrl: string;
  error?: string;
}> {
  const releaseUrl = "https://github.com/amalgative/Server/releases";
  try {
    const res = await fetchFn(LATEST_JSON_URL, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      return { ok: false, currentVersion, releaseUrl, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as { version?: unknown; tag?: unknown; url?: unknown };
    const rawVer = typeof data.version === "string" ? data.version : typeof data.tag === "string" ? data.tag : "";
    const latestVersion = rawVer.replace(/^v/i, "").trim();
    if (!latestVersion) {
      return { ok: false, currentVersion, releaseUrl, error: "latest.json missing version" };
    }
    return {
      ok: true,
      currentVersion,
      latestVersion,
      updateAvailable: cmpSemver(latestVersion, currentVersion) > 0,
      releaseUrl: typeof data.url === "string" ? data.url : `${releaseUrl}/tag/v${latestVersion}`,
    };
  } catch (e) {
    return {
      ok: false,
      currentVersion,
      releaseUrl,
      error: e instanceof Error ? e.message : "network check failed",
    };
  }
}
