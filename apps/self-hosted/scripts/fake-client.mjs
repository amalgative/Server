#!/usr/bin/env node
/**
 * Manual smoke client — stands in for the editor's collab client so you can poke
 * a running server by hand. The automated proof lives in ../test/e2e.test.ts;
 * this is for eyeballing a live server.
 *
 *   node scripts/fake-client.mjs [room] [name]
 * Env: AMED_URL (default ws://127.0.0.1:8788), AMED_TOKEN (join code, if any).
 */
import { WebSocket } from "ws";

const URL = process.env.AMED_URL ?? "ws://127.0.0.1:8788";
const ROOM = process.argv[2] ?? "doc:demo/d1";
const NAME = process.argv[3] ?? `guest-${Math.floor(process.hrtime()[1] % 1000)}`;
const TOKEN = process.env.AMED_TOKEN ?? "";

const ws = new WebSocket(URL);

ws.on("open", () => {
  console.log(`→ connected ${URL}, joining ${ROOM} as ${NAME}`);
  ws.send(
    JSON.stringify({
      t: "hello",
      protocol: 1,
      schemaVersion: "1.0.0",
      room: ROOM,
      clientId: NAME,
      token: TOKEN,
      presence: { name: NAME, color: "#3aa" },
    }),
  );
  // Draw one rectangle a second after joining.
  setTimeout(() => {
    ws.send(
      JSON.stringify({
        t: "op",
        ops: [
          {
            kind: "put",
            docId: ROOM.split("/").pop(),
            ts: 1,
            author: NAME,
            markup: {
              id: `m-${NAME}`,
              type: "rectangle",
              page: 0,
              layerId: null,
              strokeColor: "#c00",
              strokeWidth: 2,
              strokeOpacity: 1,
              fillColor: null,
              fillOpacity: 1,
              lineStyle: "solid",
              author: NAME,
              createdAt: 1,
              subject: "Demo Rect",
              x: 10,
              y: 10,
              width: 40,
              height: 30,
            },
          },
        ],
      }),
    );
    console.log("→ sent a put op");
  }, 1000);
});

ws.on("message", (d) => {
  const msg = JSON.parse(d.toString());
  if (msg.t === "welcome") console.log(`← welcome: clock=${msg.clock}, members=${msg.members.length}`);
  else if (msg.t === "op") console.log(`← op from ${msg.from}: ${msg.ops.length} op(s), clock=${msg.clock}`);
  else if (msg.t === "presence") console.log(`← presence: ${msg.members.map((m) => m.presence.name).join(", ")}`);
  else if (msg.t === "error") console.log(`← ERROR ${msg.code}: ${msg.message}`);
  else console.log("←", msg);
});

ws.on("close", () => console.log("× closed"));
ws.on("error", (e) => console.error("× error", e.message));

process.on("SIGINT", () => {
  ws.close();
  process.exit(0);
});
