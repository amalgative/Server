/**
 * The Huddle service without a server — for the properties a socket test can only see by
 * luck.
 *
 * ⚠⚠ THE ONE THAT WAS LIVE: a live update is pushed with `void notify(…)`. If the store
 * failed underneath it — measured during shutdown, when closing sockets read a database
 * that had just been closed — the rejection went UNHANDLED, and Node's default for an
 * unhandled rejection is to crash the process. The socket tests only saw it as a warning
 * after the fact, when shutdown happened to race the push.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "@amalgative/storage";
import { createHuddleService } from "../src/huddles.ts";

test("⚠⚠⚠ a store failure during a live update never becomes an unhandled rejection", { timeout: 10_000 }, async () => {
  const store = new MemoryStore();
  const svc = createHuddleService({ store, secret: "s".repeat(64), hostCode: "" });
  const created = await svc.create({ title: "T", identity: "ann@x" }, { admin: true });
  const huddleId = (created.body as { huddleId: string }).huddleId;

  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const quiet = console.error;
  console.error = () => {};
  try {
    /* Every read now fails, the way a closed database does. */
    store.getHuddle = async () => { throw new Error("database is not open"); };
    const sent: unknown[] = [];
    const leave = svc.onJoin(`project:${huddleId}`, { clientId: "c", send: (m) => sent.push(m) }, {
      kind: "huddle", huddleId, room: `project:${huddleId}`, identity: "bo@x", role: "markup", verified: false,
    });
    if (typeof leave === "function") leave();
    await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setImmediate(r));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    console.error = quiet;
  }
  assert.deepEqual(unhandled, [], "⚠⚠⚠ a failed live update escaped as an unhandled rejection — Node would crash the server");
});

test("after shutdown, nothing more is pushed", { timeout: 10_000 }, async () => {
  const store = new MemoryStore();
  const svc = createHuddleService({ store, secret: "s".repeat(64), hostCode: "" });
  /* Open mode, so `bo@x` HAS a role — in invite mode an uninvited joiner is sent nothing (currentRole). */
  const huddleId = ((await svc.create({ title: "T", identity: "ann@x", mode: "open" }, { admin: true })).body as { huddleId: string }).huddleId;
  const sent: unknown[] = [];
  svc.onJoin(`project:${huddleId}`, { clientId: "c", send: (m) => sent.push(m) }, {
    kind: "huddle", huddleId, room: `project:${huddleId}`, identity: "bo@x", role: "markup", verified: false,
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(sent.length >= 1, "the control — a joiner was sent its state");
  svc.shutdown();
  const before = sent.length;
  svc.onJoin(`project:${huddleId}`, { clientId: "d", send: (m) => sent.push(m) }, {
    kind: "huddle", huddleId, room: `project:${huddleId}`, identity: "cy@x", role: "markup", verified: false,
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sent.length, before, "a frame was pushed after shutdown");
});
