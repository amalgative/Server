/**
 * ⚠⚠ Every frame that WRITES asks `writeGate` — checked against the source, so a new
 * write frame cannot be added without deciding whether it is gated.
 *
 * Why this exists: the gate was asked only for `op`. `sheetOp`, `commentOp` and the
 * Draft frames went straight through, so a LOCKED Huddle document — or a Huddle's
 * control room — took sheet rows and comments as if no gate existed, and they would
 * have ridden into the round's archive. A behavioural test per frame proves each one;
 * this one proves there is no frame nobody thought to test.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ClientMsgSchema } from "@amalgative/protocol";
import { WRITE_KINDS } from "../src/host.ts";

/** Frames that change nothing in a room. A new frame must be added to ONE of the two lists. */
const READS = ["hello", "sheetHistoryReq", "draftPull", "chatHistoryReq", "presence", "ping"] as const;

const source = readFileSync(new URL("../src/host.ts", import.meta.url), "utf8");

/** The body of `case "<t>": { … }` up to the next case label. */
function caseBody(t: string): string {
  const start = source.indexOf(`case "${t}":`);
  assert.ok(start >= 0, `host.ts has no case for "${t}"`);
  const next = source.slice(start + 1).search(/\n\s+case "[a-zA-Z]+":/);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

test("every client frame is classified as a write or a read — a new one fails here until someone decides", () => {
  const all = ClientMsgSchema.options.map((o) => o.shape.t.value as string).sort();
  const classified = [...WRITE_KINDS, ...READS].sort();
  assert.deepEqual(all, classified, "⚠⚠ a client frame is neither in WRITE_KINDS nor in READS — is it gated?");
});

for (const kind of WRITE_KINDS) {
  test(`⚠⚠ "${kind}" asks writeGate, naming itself`, () => {
    /* ⚠ With the connection's context — the gate re-resolves the person's role from it. */
    assert.ok(caseBody(kind).includes(`opts.writeGate?.(roomId, "${kind}", joinContext)`), `the "${kind}" handler never asks writeGate (with the connection's context)`);
  });
}

test("⚠⚠⚠ an op asks writeGateNow LAST, with nothing awaited between its answer and the apply", () => {
  const body = caseBody("op");
  const gate = body.indexOf(`opts.writeGateNow?.(roomId, "op")`);
  const apply = body.indexOf("room.applyOps(");
  assert.ok(gate >= 0, "the op handler never asks writeGateNow — an op in flight across a Huddle's finish can land after its archive");
  assert.ok(apply > gate, "writeGateNow is asked AFTER the op is applied");
  assert.ok(!/\bawait\b/.test(body.slice(gate, apply)), "⚠⚠ something is awaited between writeGateNow and applyOps — the freeze can be overtaken there");
});
