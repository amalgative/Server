import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { PRODUCT_SCHEMA_VERSIONS, PROTOCOL_VERSION, SCHEMA_VERSION } from "@amalgative/protocol";
import { startControlPlane } from "../../cloud-control-plane/src/server.ts";
import { loadConfig as loadCpConfig } from "../../cloud-control-plane/src/config.ts";
import { startSessionServer } from "../src/server.ts";
import { loadConfig as loadSessConfig } from "../src/config.ts";

test("cloud control-plane and session-server expose /info and drain WS clients with 1001 server_shutdown", async () => {
  const cp = await startControlPlane({
    ...loadCpConfig({}),
    host: "127.0.0.1",
    port: 0,
    ticketSecret: "parity-ticket-secret-0123456789",
    operatorToken: "parity-operator-token-0123456789",
  });
  const sess = await startSessionServer({
    ...loadSessConfig({}),
    host: "127.0.0.1",
    port: 0,
    publicUrl: "ws://127.0.0.1:0",
    ticketSecret: "parity-ticket-secret-0123456789",
  });

  try {
    const cpInfoRes = await fetch(`${cp.url}/info`);
    assert.equal(cpInfoRes.status, 200);
    const cpInfo = (await cpInfoRes.json()) as { license: string; schemas: Record<string, string> };
    assert.equal(cpInfo.license, "Apache-2.0");
    assert.deepEqual(cpInfo.schemas, PRODUCT_SCHEMA_VERSIONS);

    const sessHttp = sess.url.replace(/^ws/, "http").replace(/:0$/, `:${sess.port}`);
    const sessInfoRes = await fetch(`http://127.0.0.1:${sess.port}/info`);
    assert.equal(sessInfoRes.status, 200);
    const sessInfo = (await sessInfoRes.json()) as { license: string; schemas: Record<string, string> };
    assert.equal(sessInfo.license, "Apache-2.0");
    assert.deepEqual(sessInfo.schemas, PRODUCT_SCHEMA_VERSIONS);
    assert.ok(sessHttp);

    // Mint a real ticket via control-plane routing and connect a WS client to session-server
    cp.tenants.upsert({ id: "t-parity", subject: "t-parity", seats: 5, exp: null });
    cp.pool.register(`ws://127.0.0.1:${sess.port}`, 0, 0);
    const routeRes = await fetch(`${cp.url}/rooms/${encodeURIComponent("doc:parity/d1")}/route`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-secret": "parity-ticket-secret-0123456789" },
      body: JSON.stringify({ tenantId: "t-parity", seatKey: "u1@firm.example", role: "editor" }),
    });
    assert.equal(routeRes.status, 200);
    const { ticket } = (await routeRes.json()) as { ticket: string };

    const ws = new WebSocket(`ws://127.0.0.1:${sess.port}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(
          JSON.stringify({
            t: "hello",
            protocol: PROTOCOL_VERSION,
            schemaVersion: SCHEMA_VERSION,
            room: "doc:parity/d1",
            clientId: "p-1",
            token: ticket,
            presence: { name: "Parity", color: "#4c9aff" },
          }),
        );
      });
      ws.on("message", (raw) => {
        if ((JSON.parse(String(raw)) as { t: string }).t === "welcome") resolve();
      });
      ws.once("error", reject);
    });

    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    await sess.close();
    const closed = await closePromise;
    assert.equal(closed.code, 1001);
    assert.equal(closed.reason, "server_shutdown");
  } finally {
    await cp.close();
  }
});
