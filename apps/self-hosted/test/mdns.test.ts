import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeMdnsResponse, isAmalgativeMdnsQuery, MDNS_BROWSE_TYPE, MDNS_SERVICE_TYPE } from "../src/mdns.ts";

function buildQuery(name: string): Buffer {
  const parts = name.split(".").map((label) => {
    const b = Buffer.from(label, "utf8");
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(1, 4); // QDCOUNT=1
  const tail = Buffer.from([0, 0, 12, 0, 1]); // null + QTYPE=PTR + QCLASS=IN
  return Buffer.concat([hdr, ...parts, tail]);
}

test("isAmalgativeMdnsQuery matches _amalgative._tcp.local and service-discovery queries", () => {
  assert.equal(isAmalgativeMdnsQuery(buildQuery(MDNS_SERVICE_TYPE)), true);
  assert.equal(isAmalgativeMdnsQuery(buildQuery(MDNS_BROWSE_TYPE)), true);
  assert.equal(isAmalgativeMdnsQuery(buildQuery("_http._tcp.local")), false);
  assert.equal(isAmalgativeMdnsQuery(Buffer.from([0, 1, 2])), false);
});

test("encodeMdnsResponse packs PTR, SRV, TXT, and A records with valid DNS header", () => {
  const pkt = encodeMdnsResponse({
    instanceName: "Amalgative-Server-office",
    hostFqdn: "office.local",
    port: 8788,
    ipv4s: ["192.168.1.42"],
    txt: ["version=0.2.9", "tls=0", "pki=1"],
  });
  assert.equal(pkt.readUInt16BE(2), 0x8400); // QR=1, AA=1
  assert.equal(pkt.readUInt16BE(6), 5); // 2 PTR + SRV + TXT + A
  assert.ok(pkt.includes(Buffer.from("version=0.2.9", "utf8")));
  assert.ok(pkt.includes(Buffer.from([192, 168, 1, 42])));
});
