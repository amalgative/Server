import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { LinkRateLimiter, SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer } from "../src/server.ts";
import { loadConfig } from "../src/config.ts";
import { isBlockedPkiHost } from "../src/pkiRelay.ts";
import { createWebhookService } from "../src/webhooks.ts";

test("SSRF host guard blocks expanded IPv6, NAT64, 6to4, discard, site-local, and shorthand IPv4", () => {
  const blocked = [
    "localhost",
    "foo.localhost",
    "printer.local",
    "metadata.internal",
    "0:0:0:0:0:0:0:1",
    "[::1]",
    "[::]",
    "[::ffff:127.0.0.1]",
    "[::ffff:7f00:1]",
    "[64:ff9b::169.254.169.254]",
    "[64:ff9b::a9fe:a9fe]",
    "[64:ff9b:1::10.0.0.1]",
    "[100::1]",
    "[2002:7f00:0001::]",
    "[fec0::1]",
    "[fc00::1]",
    "[fe80::1%eth0]",
    "0177.0.0.1",
    "0x7f.0.0.1",
    "127.1",
    "169.254.169",
    "0x7f000001",
    "2130706433",
  ];
  for (const host of blocked) {
    assert.equal(isBlockedPkiHost(host), true, `expected ${host} to be blocked`);
  }

  for (const allowed of ["tsa.digicert.com", "ocsp.sectigo.com", "8.8.8.8", "[2606:4700:4700::1111]"]) {
    assert.equal(isBlockedPkiHost(allowed), false, `expected ${allowed} to be allowed`);
  }
});

test("webhooks refuse HTTP 3xx redirects instead of following into internal targets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-webhook-redir-"));
  const store = new SqliteStore(join(dir, "rooms.db"));
  const seenUrls: string[] = [];
  const svc = createWebhookService({
    store,
    dev: false,
    lookupFn: async () => [{ address: "93.184.216.34" }],
    fetchFn: async (input, init) => {
      seenUrls.push(String(input));
      assert.equal(init?.redirect, "manual");
      return new Response(null, {
        status: 307,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      });
    },
  });
  try {
    const created = await svc.createWebhook({ url: "https://hooks.example.com/amed", events: ["*"] });
    assert.equal(created.status, 201);
    const id = (created.body as { webhook: { id: string } }).webhook.id;
    const tested = await svc.sendTest({ id });
    assert.equal(tested.status, 502);
    assert.match(JSON.stringify(tested.body), /redirects are not permitted/);
    assert.deepEqual(seenUrls, ["https://hooks.example.com/amed"]);
  } finally {
    svc.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("LinkRateLimiter caps memory under >2000 unique token hashes", () => {
  const limiter = new LinkRateLimiter({ perWindow: 10, windowMs: 60_000 }, 128);
  for (let i = 0; i < 2_500; i++) {
    assert.equal(limiter.allow(`k-${i}`, 50_000), true);
  }
  assert.equal(limiter.size, 128);
});

test("WebSocket abuse resistance: malformed frames, invalid schemas, oversized payload, and flood do not wedge healthy clients", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-ws-hardening-"));
  const cfg = {
    ...loadConfig({}),
    host: "127.0.0.1",
    port: 0,
    dataDir: dir,
    joinCode: "hard-join",
    adminToken: "hard-admin",
    dev: true,
  };
  const srv = await startSelfHostedServer(cfg);
  try {
    // 1. Abusive client sends garbage + invalid schema + flood.
    const bad = new WebSocket(srv.url);
    await new Promise<void>((resolve, reject) => {
      bad.on("open", resolve);
      bad.on("error", reject);
    });
    const badMsgs: string[] = [];
    bad.on("message", (d) => badMsgs.push(String(d)));
    bad.send("not-json");
    bad.send("12345");
    bad.send(Buffer.from([0xff, 0x00, 0xfe, 0x01]));
    bad.send(JSON.stringify({ t: "unknown_frame" }));
    // Authenticate then flood > maxOpsPerSecond (200) in one burst.
    bad.send(
      JSON.stringify({
        t: "hello",
        protocol: 1,
        schemaVersion: "1.0.0",
        room: "doc:proj/abusive",
        clientId: "bad-c1",
        token: "hard-join",
        presence: { name: "Bad", color: "#ff4444" },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    bad.send(
      JSON.stringify({
        t: "op",
        ops: Array.from({ length: 501 }, (_, i) => ({
          t: "add",
          docId: "abusive",
          page: 1,
          id: `m-${i}`,
          kind: "rect",
          author: "Bad",
          x: 0,
          y: 0,
          w: 10,
          h: 10,
        })),
      }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(badMsgs.some((m) => m.includes("error")));

    // 2. Oversized WS frame (>512 KiB maxMessageBytes) closes cleanly without crashing server.
    const bigWs = new WebSocket(srv.url);
    const bigClose = new Promise<number>((resolve) => {
      bigWs.on("close", (code) => resolve(code));
    });
    await new Promise<void>((resolve) => bigWs.on("open", resolve));
    bigWs.send("x".repeat(600 * 1024));
    const closeCode = await bigClose;
    assert.equal(closeCode, 1009);

    // 3. Healthy client connects and completes hello -> welcome right after.
    const good = new WebSocket(srv.url);
    const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("healthy client timeout")), 5000);
      good.on("open", () => {
        good.send(
          JSON.stringify({
            t: "hello",
            protocol: 1,
            schemaVersion: "1.0.0",
            room: "doc:proj/healthy",
            clientId: "good-c1",
            token: "hard-join",
            presence: { name: "Good", color: "#38bdf8" },
          }),
        );
      });
      good.on("message", (d) => {
        const msg = JSON.parse(String(d)) as Record<string, unknown>;
        if (msg.t === "welcome") {
          clearTimeout(t);
          resolve(msg);
        }
      });
      good.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
    assert.equal(welcome.t, "welcome");

    bad.close();
    good.close();
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
