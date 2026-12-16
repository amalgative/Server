/**
 * Optional, opt-in stateless Web PKI CORS relay (`/pki/{tsa,ocsp,crl,aia}` + root aliases).
 *
 * Matches Redline Web's `src/engine/sign/webPkiRelay.ts` and `tools/pki-relay/worker.mjs`
 * contract, with added Node DNS-resolution SSRF protection so a self-hosted server on a
 * firm's LAN cannot be used to probe internal services or cloud metadata endpoints.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { LinkRateLimiter } from "@amalgative/storage";

export interface PkiRouteSpec {
  kind: "tsa" | "ocsp" | "crl" | "aia";
  method: "GET" | "POST";
  reqCap: number;
  resCap: number;
  reqType: string;
}

export const PKI_ROUTES: Record<string, PkiRouteSpec> = {
  tsa: { kind: "tsa", method: "POST", reqCap: 64 * 1024, resCap: 512 * 1024, reqType: "application/timestamp-query" },
  ocsp: { kind: "ocsp", method: "POST", reqCap: 64 * 1024, resCap: 512 * 1024, reqType: "application/ocsp-request" },
  crl: { kind: "crl", method: "GET", reqCap: 0, resCap: 5 * 1024 * 1024, reqType: "" },
  aia: { kind: "aia", method: "GET", reqCap: 0, resCap: 512 * 1024, reqType: "" },
};

const MAX_REDIRECTS = 3;

export function matchPkiRoute(pathname: string): PkiRouteSpec | null {
  const m = /^\/(?:pki\/)?(tsa|ocsp|crl|aia)$/.exec(pathname);
  return m ? (PKI_ROUTES[m[1]!] ?? null) : null;
}

function isBlockedIPv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((n) => n < 0 || n > 255)) return true;
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isBlockedIPv6(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!bare.includes(":")) return false;
  if (bare === "::" || bare === "::1") return true;
  if (bare.startsWith("::ffff:")) {
    const rest = bare.slice("::ffff:".length);
    if (isBlockedIPv4(rest)) return true;
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
    if (hex) {
      const hi = Number.parseInt(hex[1]!, 16);
      const lo = Number.parseInt(hex[2]!, 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isBlockedIPv4(v4)) return true;
    }
    return true; // Refuse all IPv4-mapped IPv6 literals by default unless proven public above
  }
  const head = Number.parseInt(bare.split(":")[0] || "0", 16);
  if ((head & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
  if ((head & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((head & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  if (bare.startsWith("2001:db8:") || bare.startsWith("2001:0db8:")) return true; // Documentation
  return false;
}

export function isBlockedPkiHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!.replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  if (isBlockedIPv4(host)) return true;
  if (isBlockedIPv6(host)) return true;
  return false;
}

export class PkiTargetError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export function parseAndValidatePkiTarget(raw: string | null): URL {
  if (!raw || !raw.trim()) throw new PkiTargetError("Missing ?target= query parameter.", 400);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new PkiTargetError("Invalid ?target= URL.", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PkiTargetError("Only http/https targets are permitted.", 400);
  }
  if (url.username || url.password) {
    throw new PkiTargetError("Embedded credentials are not permitted.", 400);
  }
  if (isBlockedPkiHost(url.hostname)) {
    throw new PkiTargetError(`Blocked private or local target host: ${url.hostname}`, 400);
  }
  return url;
}

export type LookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;
export type FetchFn = typeof globalThis.fetch;

const defaultLookup: LookupFn = (hostname) => dnsLookup(hostname, { all: true });

export async function resolvePublicTarget(url: URL, lookup: LookupFn = defaultLookup): Promise<void> {
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(bare)) {
    if (isBlockedPkiHost(bare)) throw new PkiTargetError(`Blocked private or local target IP: ${bare}`, 400);
    return;
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(bare);
  } catch {
    throw new PkiTargetError(`Could not resolve target host: ${bare}`, 502);
  }
  if (!addrs || addrs.length === 0) {
    throw new PkiTargetError(`Target host resolved to no addresses: ${bare}`, 502);
  }
  for (const a of addrs) {
    if (isBlockedPkiHost(a.address)) {
      throw new PkiTargetError(`Blocked target host resolving to private or local address: ${bare}`, 400);
    }
  }
}

function readReqCapped(req: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return reject(new PkiTargetError(`Payload exceeds ${maxBytes} byte limit.`, 413));
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      if (over) return;
      total += c.length;
      if (total > maxBytes) {
        over = true;
        chunks.length = 0;
        req.resume();
        reject(new PkiTargetError(`Payload exceeds ${maxBytes} byte limit.`, 413));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!over) resolve(new Uint8Array(Buffer.concat(chunks, total)));
    });
    req.on("error", () => {
      if (!over) reject(new PkiTargetError("Request stream interrupted.", 400));
    });
  });
}

async function readStreamCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new PkiTargetError(`Upstream payload exceeds ${maxBytes} byte limit.`, 502);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export interface PkiRelayOptions {
  origin?: string;
  timeoutMs?: number;
  limiter?: LinkRateLimiter;
  lookup?: LookupFn;
  fetchFn?: FetchFn;
}

export function createPkiRelayHandler(opts: PkiRelayOptions = {}) {
  const origin = (opts.origin || "*").trim() || "*";
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const lookup = opts.lookup ?? defaultLookup;
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  const corsHeaders = (): Record<string, string> => ({
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type",
    "access-control-max-age": "86400",
    vary: "Origin",
  });

  const text = (res: ServerResponse, status: number, message: string) => {
    const buf = Buffer.from(message, "utf8");
    res.writeHead(status, {
      ...corsHeaders(),
      "content-type": "text/plain; charset=utf-8",
      "content-length": String(buf.byteLength),
      "cache-control": "no-store",
    });
    res.end(buf);
  };

  return async function handlePkiRelay(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const route = matchPkiRoute(url.pathname);
    if (!route) return false;

    if (req.method === "OPTIONS") {
      res.writeHead(204, { ...corsHeaders(), "content-length": "0" });
      res.end();
      return true;
    }

    if (req.method !== route.method) {
      text(res, 405, `Expected ${route.method}`);
      return true;
    }

    if (opts.limiter) {
      const who = `pki:${req.socket?.remoteAddress ?? "?"}`;
      if (!opts.limiter.allow(who, Date.now())) {
        text(res, 429, "Rate limit exceeded.");
        return true;
      }
    }

    let currentUrl: URL;
    try {
      currentUrl = parseAndValidatePkiTarget(url.searchParams.get("target"));
      await resolvePublicTarget(currentUrl, lookup);
    } catch (e) {
      const status = e instanceof PkiTargetError ? e.status : 400;
      text(res, status, e instanceof Error ? e.message : String(e));
      return true;
    }

    let body: Uint8Array | undefined;
    if (route.method === "POST") {
      try {
        body = await readReqCapped(req, route.reqCap);
      } catch (e) {
        const status = e instanceof PkiTargetError ? e.status : 413;
        text(res, status, e instanceof Error ? e.message : String(e));
        return true;
      }
    }

    try {
      let upstream: Response | undefined;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        upstream = await fetchFn(currentUrl.toString(), {
          method: route.method,
          headers: route.reqType ? { "content-type": route.reqType } : undefined,
          body: body ? Buffer.from(body) : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (upstream.status >= 300 && upstream.status < 400) {
          const loc = upstream.headers.get("location");
          if (!loc || hop === MAX_REDIRECTS) {
            text(res, 502, "Too many redirects from PKI upstream.");
            return true;
          }
          currentUrl = parseAndValidatePkiTarget(new URL(loc, currentUrl).toString());
          await resolvePublicTarget(currentUrl, lookup);
          continue;
        }
        break;
      }

      if (!upstream) {
        text(res, 502, "Upstream relay failure");
        return true;
      }
      const payload = await readStreamCapped(upstream.body, route.resCap);
      res.writeHead(upstream.status, {
        ...corsHeaders(),
        "content-type": upstream.headers.get("content-type") || "application/octet-stream",
        "content-length": String(payload.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(Buffer.from(payload));
    } catch (e) {
      const status = e instanceof PkiTargetError ? e.status : 502;
      text(res, status, e instanceof Error ? e.message : "Upstream relay failure");
    }
    return true;
  };
}
