/**
 * Optional zero-dependency mDNS responder advertising `_amalgative._tcp.local`
 * on UDP 224.0.0.251:5353 when `AMED_MDNS=1`.
 */

import { createSocket } from "node:dgram";
import { hostname } from "node:os";

export const MDNS_ADDR = "224.0.0.251";
export const MDNS_PORT = 5353;
export const MDNS_SERVICE_TYPE = "_amalgative._tcp.local";
export const MDNS_BROWSE_TYPE = "_services._dns-sd._udp.local";

function encodeDnsName(name: string): Buffer {
  const parts = name
    .replace(/\.+$/, "")
    .split(".")
    .filter(Boolean);
  const chunks: Buffer[] = [];
  for (const label of parts) {
    const b = Buffer.from(label, "utf8");
    if (b.length > 63) throw new Error(`DNS label too long: ${label}`);
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function encodeTxtStrings(entries: string[]): Buffer {
  const parts = entries.map((s) => {
    const b = Buffer.from(s, "utf8").subarray(0, 255);
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat(parts);
}

function rrRecord(name: string, type: number, cls: number, ttl: number, rdata: Buffer): Buffer {
  const encodedName = encodeDnsName(name);
  const meta = Buffer.alloc(10);
  meta.writeUInt16BE(type, 0);
  meta.writeUInt16BE(cls, 2);
  meta.writeUInt32BE(ttl, 4);
  meta.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodedName, meta, rdata]);
}

function decodeDnsName(buf: Buffer, offset: number): { name: string; next: number } | null {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let endPos = offset;
  for (let steps = 0; steps < 64 && pos < buf.length; steps++) {
    const len = buf[pos]!;
    if (len === 0) {
      if (!jumped) endPos = pos + 1;
      return { name: labels.join("."), next: endPos };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1]!;
      if (!jumped) endPos = pos + 2;
      jumped = true;
      pos = ptr;
      continue;
    }
    pos++;
    if (pos + len > buf.length) return null;
    labels.push(buf.subarray(pos, pos + len).toString("utf8"));
    pos += len;
  }
  return null;
}

/** Check whether an incoming mDNS query asks about `_amalgative._tcp.local`, `_services._dns-sd._udp.local`, or the host name. */
export function isAmalgativeMdnsQuery(packet: Buffer, hostFqdn?: string): boolean {
  if (packet.length < 12) return false;
  const flags = packet.readUInt16BE(2);
  if ((flags & 0x8000) !== 0) return false; // ignore responses
  const qdCount = packet.readUInt16BE(4);
  let pos = 12;
  const wantHost = hostFqdn?.toLowerCase().replace(/\.+$/, "");
  for (let i = 0; i < qdCount && pos < packet.length; i++) {
    const decoded = decodeDnsName(packet, pos);
    if (!decoded || decoded.next + 4 > packet.length) return false;
    const qname = decoded.name.toLowerCase();
    pos = decoded.next + 4;
    if (qname === MDNS_SERVICE_TYPE || qname === MDNS_BROWSE_TYPE || (wantHost && qname === wantHost) || qname.endsWith(`.${MDNS_SERVICE_TYPE}`)) {
      return true;
    }
  }
  return false;
}

export interface MdnsAnnouncementOpts {
  instanceName: string;
  hostFqdn: string;
  port: number;
  ipv4s: string[];
  txt: string[];
  ttl?: number;
}

/** Build an mDNS response advertising PTR, SRV, TXT, and A records for Amalgative Server. */
export function encodeMdnsResponse(opts: MdnsAnnouncementOpts): Buffer {
  const ttl = opts.ttl ?? 120;
  const instanceFqdn = `${opts.instanceName}.${MDNS_SERVICE_TYPE}`;
  const hostTarget = opts.hostFqdn.replace(/\.+$/, "");
  const records: Buffer[] = [];

  // PTR _services._dns-sd._udp.local -> _amalgative._tcp.local
  records.push(rrRecord(MDNS_BROWSE_TYPE, 12, 0x0001, ttl, encodeDnsName(MDNS_SERVICE_TYPE)));
  // PTR _amalgative._tcp.local -> <instance>._amalgative._tcp.local
  records.push(rrRecord(MDNS_SERVICE_TYPE, 12, 0x0001, ttl, encodeDnsName(instanceFqdn)));

  // SRV <instance>._amalgative._tcp.local -> port + hostTarget
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(0, 0);
  srvHead.writeUInt16BE(0, 2);
  srvHead.writeUInt16BE(opts.port, 4);
  records.push(rrRecord(instanceFqdn, 33, 0x8001, ttl, Buffer.concat([srvHead, encodeDnsName(hostTarget)])));

  // TXT <instance>._amalgative._tcp.local
  records.push(rrRecord(instanceFqdn, 16, 0x8001, ttl, encodeTxtStrings(opts.txt)));

  // A records
  for (const ip of opts.ipv4s) {
    const octets = ip.split(".").map((n) => Number.parseInt(n, 10));
    if (octets.length === 4 && octets.every((n) => n >= 0 && n <= 255)) {
      records.push(rrRecord(hostTarget, 1, 0x8001, ttl, Buffer.from(octets)));
    }
  }

  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(0, 0); // ID
  hdr.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  hdr.writeUInt16BE(0, 4); // QDCOUNT
  hdr.writeUInt16BE(records.length, 6); // ANCOUNT
  hdr.writeUInt16BE(0, 8);
  hdr.writeUInt16BE(0, 10);
  return Buffer.concat([hdr, ...records]);
}

export interface MdnsHandle {
  close(): Promise<void>;
}

export async function startMdnsResponder(opts: {
  port: number;
  ipv4s: string[];
  version: string;
  tls: boolean;
  pkiRelay: boolean;
  workspaceId: string;
  onWarn?: (msg: string) => void;
}): Promise<MdnsHandle | null> {
  const safeHost = hostname().replace(/[^a-zA-Z0-9-]/g, "-") || "amalgative-server";
  const instanceName = `Amalgative-Server-${safeHost}`.slice(0, 60);
  const hostFqdn = `${safeHost}.local`;

  const response = encodeMdnsResponse({
    instanceName,
    hostFqdn,
    port: opts.port,
    ipv4s: opts.ipv4s,
    txt: [
      `version=${opts.version}`,
      `tls=${opts.tls ? "1" : "0"}`,
      `pki=${opts.pkiRelay ? "1" : "0"}`,
      `workspace=${opts.workspaceId}`,
      "path=/info",
    ],
  });

  const sock = createSocket({ type: "udp4", reuseAddr: true });
  let closed = false;

  return new Promise<MdnsHandle | null>((resolve) => {
    let settled = false;
    const finish = (val: MdnsHandle | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    sock.on("error", (err) => {
      opts.onWarn?.(`mDNS responder warning: ${err.message}`);
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      finish(null);
    });

    sock.on("message", (msg) => {
      if (closed) return;
      if (isAmalgativeMdnsQuery(msg, hostFqdn)) {
        sock.send(response, MDNS_PORT, MDNS_ADDR, () => {});
      }
    });

    sock.bind(MDNS_PORT, () => {
      try {
        sock.setMulticastTTL(255);
        sock.setMulticastLoopback(true);
        sock.addMembership(MDNS_ADDR);
        // Unsolicited startup announcement
        sock.send(response, MDNS_PORT, MDNS_ADDR, () => {});
        const timer = setInterval(() => {
          if (!closed) sock.send(response, MDNS_PORT, MDNS_ADDR, () => {});
        }, 60_000);
        timer.unref();
        finish({
          close: async () => {
            if (closed) return;
            closed = true;
            clearInterval(timer);
            try {
              const goodbye = encodeMdnsResponse({
                instanceName,
                hostFqdn,
                port: opts.port,
                ipv4s: opts.ipv4s,
                txt: [`version=${opts.version}`],
                ttl: 0,
              });
              sock.send(goodbye, MDNS_PORT, MDNS_ADDR, () => {});
            } catch {
              /* ignore */
            }
            await new Promise<void>((r) => {
              try {
                sock.close(() => r());
              } catch {
                r();
              }
            });
          },
        });
      } catch (err) {
        opts.onWarn?.(`mDNS membership warning: ${err instanceof Error ? err.message : String(err)}`);
        try {
          sock.close();
        } catch {
          /* ignore */
        }
        finish(null);
      }
    });
  });
}
