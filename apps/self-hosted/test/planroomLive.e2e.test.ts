import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import type { PlanroomStateFrame } from "@amalgative/protocol";
import { addFile, bearer, connect, pdf, planroom, post, sha, withServer } from "./planroomHelpers.ts";

async function fakeRelay() {
  const got: { from: string; to: string[]; data: string }[] = [];
  const srv = createServer((sock) => {
    let inData = false;
    let buf = "";
    let msg = { from: "", to: [] as string[], data: "" };
    sock.write("220 planroom-relay ESMTP\r\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            got.push(msg);
            msg = { from: "", to: [], data: "" };
            sock.write("250 2.0.0 queued\r\n");
          } else {
            msg.data += (line.startsWith("..") ? line.slice(1) : line) + "\n";
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith("EHLO")) sock.write("250-relay\r\n250 8BITMIME\r\n");
        else if (up.startsWith("HELO")) sock.write("250 relay\r\n");
        else if (up.startsWith("MAIL FROM:")) {
          msg.from = line.slice(10).trim();
          sock.write("250 OK\r\n");
        } else if (up.startsWith("RCPT TO:")) {
          msg.to.push(line.slice(8).trim());
          sock.write("250 OK\r\n");
        } else if (up === "DATA") {
          inData = true;
          sock.write("354 go ahead\r\n");
        } else if (up === "QUIT") {
          sock.write("221 bye\r\n");
          sock.end();
        } else if (up === "RSET" || up === "NOOP") {
          sock.write("250 OK\r\n");
        } else {
          sock.write("502 not here\r\n");
        }
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address() as { port: number };
  return {
    port: addr.port,
    got,
    close: () => new Promise<void>((res) => srv.close(() => res())),
  };
}

async function waitForState(
  next: () => Promise<unknown>,
  pred: (f: PlanroomStateFrame) => boolean,
): Promise<PlanroomStateFrame> {
  for (let i = 0; i < 20; i++) {
    const f = (await next()) as { t: string };
    if (f.t === "planroomState" && pred(f as unknown as PlanroomStateFrame)) {
      return f as unknown as PlanroomStateFrame;
    }
  }
  throw new Error("did not receive expected planroomState frame");
}

test("joining project:<planroomId> pushes initial planroomState and live updates on folder, file, checkout, and checkin", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const pr = await planroom(http);
    const bo = await pr.join("bo@x.example");
    const ctl = await connect(ws, `project:${pr.id}`, bo, "ctl-bo");
    assert.equal(ctl.first.t, "welcome");

    const init = await waitForState(ctl.next, (f) => f.planroomId === pr.id);
    assert.deepEqual(init.folders, ["/"]);
    assert.deepEqual(init.files, []);

    const mkFolder = await post(pr.url("/folders"), { path: "/Structural" }, bearer(pr.host));
    assert.equal(mkFolder.status, 200);
    const afterFolder = await waitForState(ctl.next, (f) => f.folders.includes("/Structural"));
    assert.ok(afterFolder.folders.includes("/Structural"));

    const v1 = pdf("v1");
    const fileId = await addFile(http, pr.id, pr.host, "S-101.pdf", v1, "/Structural");
    const afterFile = await waitForState(ctl.next, (f) => f.files.some((x) => x.fileId === fileId));
    assert.equal(afterFile.files.find((x) => x.fileId === fileId)?.currentVersion, 1);

    const co = await post(pr.url(`/files/${fileId}/checkout`), {}, bearer(pr.host));
    assert.equal(co.status, 200);
    const afterCo = await waitForState(
      ctl.next,
      (f) => f.files.find((x) => x.fileId === fileId)?.checkout?.holder === "ann@x",
    );
    assert.equal(afterCo.files.find((x) => x.fileId === fileId)?.checkout?.holder, "ann@x");

    const v2 = pdf("v2");
    const ci = await fetch(pr.url(`/files/${fileId}/checkin?sha256=${sha(v2)}`), {
      method: "PUT",
      headers: bearer(pr.host),
      body: v2,
    });
    assert.equal(ci.status, 200);
    const afterCi = await waitForState(
      ctl.next,
      (f) => {
        const entry = f.files.find((x) => x.fileId === fileId);
        return entry?.currentVersion === 2 && !entry.checkout;
      },
    );
    assert.equal(afterCi.files.find((x) => x.fileId === fileId)?.currentVersion, 2);
  });
});

test("Plan Room invites refuse a wrong join code and send SMTP email when code matches", { timeout: 30_000 }, async () => {
  const relay = await fakeRelay();
  try {
    await withServer(
      async ({ http }) => {
        const pr = await planroom(http);
        const bad = await post(
          pr.url("/invites"),
          { email: "cy@firm.example", role: "markup", code: "WRONG-CODE" },
          bearer(pr.host),
        );
        assert.equal(bad.status, 400);
        assert.equal(relay.got.length, 0);

        const ok = await post(
          pr.url("/invites"),
          { email: "cy@firm.example", role: "markup", code: pr.code },
          bearer(pr.host),
        );
        assert.equal(ok.status, 200);
        assert.equal(ok.body.mail.sent, true);
        assert.match(ok.body.mail.text, /Join a Plan Room/);
        assert.equal(relay.got.length, 1);
        assert.equal(relay.got[0]!.to[0], "<cy@firm.example>");
      },
      {
        smtpUrl: `smtp://127.0.0.1:${relay.port}`,
        mailFrom: '"Amalgative Plan Room" <planroom@probe.example>',
        publicUrl: "https://collab.probe.example",
      },
    );
  } finally {
    await relay.close();
  }
});
