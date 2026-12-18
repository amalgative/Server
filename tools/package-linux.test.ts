import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDebFromEntries, renderRpmSpec } from "./package-linux.mjs";

test("buildDebFromEntries emits a valid Debian ar archive with control, data, and systemd unit", () => {
  const deb = buildDebFromEntries({
    version: "0.2.11",
    arch: "amd64",
    entries: [
      { name: "server.mjs", type: "file", mode: 0o644, data: Buffer.from("console.log('ok');") },
      { name: "start.sh", type: "file", mode: 0o755, data: Buffer.from("#!/bin/sh\n") },
      { name: "server.env.example", type: "file", mode: 0o644, data: Buffer.from("AMED_SERVER_PORT=8788\n") },
    ],
  });
  assert.equal(deb.subarray(0, 8).toString("ascii"), "!<arch>\n");
  const text = deb.toString("latin1");
  assert.ok(text.includes("debian-binary"));
  assert.ok(text.includes("2.0\n"));
  assert.ok(text.includes("control.tar.gz"));
  assert.ok(text.includes("data.tar.gz"));

  const spec = renderRpmSpec("0.2.11");
  assert.match(spec, /Name:\s+amalgative-server/);
  assert.match(spec, /Version:\s+0\.2\.11/);
  assert.match(spec, /amalgative-server\.service/);
});
