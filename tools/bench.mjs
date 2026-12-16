/**
 * Standalone multi-client WebSocket load generator (`tools/bench.mjs`).
 *
 * Usage:
 *   node tools/bench.mjs [--clients 20] [--ops 10]
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseFlag(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) {
    const v = Number.parseInt(process.argv[idx + 1], 10);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return fallback;
}

const CLIENT_COUNT = parseFlag("--clients", 20);
const OPS_PER_CLIENT = parseFlag("--ops", 10);

const { startSelfHostedServer } = await import(pathToFileURL(join(ROOT, "apps/self-hosted/src/server.ts")).href);
const { PROTOCOL_VERSION, SCHEMA_VERSION } = await import("@amalgative/protocol");

const dataDir = mkdtempSync(join(tmpdir(), "amed-bench-"));
const server = await startSelfHostedServer({
  host: "127.0.0.1",
  port: 0,
  dataDir,
  licenseKey: undefined,
  licensePubKey: undefined,
  dev: true,
  joinCode: "bench-code",
  adminToken: "bench-admin",
  maxRooms: 0,
  maxMembersPerRoom: Math.max(50, CLIENT_COUNT + 5),
  tlsCertPath: undefined,
  tlsKeyPath: undefined,
  allowlistOnly: false,
  workspaceId: "wsp_bench",
  hostCode: "",
});

const sockets = [];
try {
  const latencies = [];
  const startWall = performance.now();

  await Promise.all(
    Array.from({ length: CLIENT_COUNT }, async (_, c) => {
      const ws = new WebSocket(server.url);
      sockets.push(ws);
      await new Promise((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", () => {
          ws.send(
            JSON.stringify({
              t: "hello",
              protocol: PROTOCOL_VERSION,
              schemaVersion: SCHEMA_VERSION,
              room: `doc:bench/d${c % 4}`,
              clientId: `bench-${c}`,
              token: "bench-code",
              presence: { name: `Bench ${c}`, color: "#08f" },
            }),
          );
          resolve();
        });
      });

      await new Promise((resolve) => {
        const onMsg = (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.t === "welcome") {
            ws.off("message", onMsg);
            resolve();
          }
        };
        ws.on("message", onMsg);
      });

      for (let i = 0; i < OPS_PER_CLIENT; i++) {
        const t0 = performance.now();
        const chatId = `b-${c}-${i}`;
        const ack = new Promise((resolve) => {
          const onAck = (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.t === "chatMessage" && msg.message && msg.message.id === chatId) {
              ws.off("message", onAck);
              latencies.push(performance.now() - t0);
              resolve();
            }
          };
          ws.on("message", onAck);
        });
        ws.send(JSON.stringify({ t: "chatSend", id: chatId, body: `Bench msg ${i}` }));
        await ack;
      }
    }),
  );

  const elapsedSec = (performance.now() - startWall) / 1000;
  const totalOps = CLIENT_COUNT * OPS_PER_CLIENT;
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] ?? 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] ?? 0;
  const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

  console.log(
    `bench: ${CLIENT_COUNT} clients × ${OPS_PER_CLIENT} ops = ${totalOps} acked ops in ${elapsedSec.toFixed(2)}s ` +
      `(${(totalOps / elapsedSec).toFixed(1)} ops/s, p50=${p50.toFixed(1)}ms, p95=${p95.toFixed(1)}ms, rss=${rssMb}MB)`,
  );
} finally {
  for (const ws of sockets) ws.terminate();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
}
