import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SelfHostedConfig } from "../src/config.ts";
import { startSelfHostedServer } from "../src/server.ts";

function makeMockSmtp(): Promise<{ port: number; messages: string[]; close: () => Promise<void> }> {
  const messages: string[] = [];
  const srv = createNetServer((sock) => {
    sock.write("220 mock.smtp ESMTP\r\n");
    let inData = false;
    let buf = "";
    let msg = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\r\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (inData) {
          if (line === ".") {
            messages.push(msg);
            msg = "";
            inData = false;
            sock.write("250 OK queued\r\n");
          } else {
            msg += line + "\n";
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) sock.write("250 mock.smtp\r\n");
        else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) sock.write("250 OK\r\n");
        else if (upper === "DATA") {
          inData = true;
          sock.write("354 Start mail input\r\n");
        } else if (upper === "QUIT") {
          sock.write("221 Bye\r\n");
          sock.end();
        } else sock.write("250 OK\r\n");
      }
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      resolve({
        port: (srv.address() as { port: number }).port,
        messages,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

function baseConfig(dataDir: string, smtpPort: number): SelfHostedConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: "sr-admin-secret",
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_sr_test",
    hostCode: "sr-host-code",
    smtpUrl: `smtp://127.0.0.1:${smtpPort}`,
    mailFrom: "sign@firm.example",
    publicUrl: "https://collab.firm.example",
  };
}

test("multi-signer envelopes enforce turn order, signer tokens, monotonicity, SMTP invites, and /open/sign", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amed-signreq-"));
  const smtp = await makeMockSmtp();
  const server = await startSelfHostedServer(baseConfig(dir, smtp.port));
  const base = server.url.replace(/^ws/, "http");
  const admin = { authorization: "Bearer sr-admin-secret", "content-type": "application/json" };

  try {
    // /info advertises signRequests
    const info = (await (await fetch(`${base}/info`)).json()) as { signRequests?: { enabled: boolean } };
    assert.equal(info.signRequests?.enabled, true);

    // Wrong hostCode rejected with 403
    const denied = await fetch(`${base}/sign-requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hostCode: "wrong",
        title: "Permit Set",
        documentName: "permit.pdf",
        documentSha256: "a".repeat(64),
        createdBy: "lead@firm.example",
        routingOrder: "sequential",
        signers: [{ name: "Alice", email: "alice@firm.example" }],
      }),
    });
    assert.equal(denied.status, 403);

    // Create sequential 2-signer envelope with sendInvites=true
    const createRes = await fetch(`${base}/sign-requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hostCode: "sr-host-code",
        title: "Steel Shop Drawings",
        documentName: "steel-rev3.pdf",
        documentSha256: "b".repeat(64),
        createdBy: "lead@firm.example",
        routingOrder: "sequential",
        sendInvites: true,
        signers: [
          { name: "Alice Eng", email: "alice@firm.example", role: "Engineer" },
          { name: "Bob Arch", email: "bob@firm.example", role: "Architect" },
        ],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      envelope: { id: string; status: string; signers: { id: string }[] };
      manageKey: string;
      signerTokens: Record<string, string>;
      mailResults: Record<string, { sent: boolean }>;
    };
    const id = created.envelope.id;
    const aliceId = created.envelope.signers[0]!.id;
    const bobId = created.envelope.signers[1]!.id;
    assert.equal(created.envelope.status, "sent");
    assert.equal(created.mailResults[aliceId]?.sent, true);
    assert.equal(smtp.messages.length, 1);

    // Out-of-order signer (Bob) rejected with 409
    const ooo = await fetch(`${base}/sign-requests/${id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signerId: bobId, action: "signed", token: created.signerTokens[bobId] }),
    });
    assert.equal(ooo.status, 409);

    // Wrong signer token rejected with 403
    const badTok = await fetch(`${base}/sign-requests/${id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signerId: aliceId, action: "viewed", token: "wrong-token" }),
    });
    assert.equal(badTok.status, 403);

    // Alice signs -> advances turn and mails Bob
    const aliceSign = await fetch(`${base}/sign-requests/${id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signerId: aliceId, action: "signed", token: created.signerTokens[aliceId], note: "Stamped" }),
    });
    assert.equal(aliceSign.status, 200);
    const afterAlice = (await aliceSign.json()) as { envelope: { status: string }; nextEligibleSignerIds: string[] };
    assert.equal(afterAlice.envelope.status, "sent");
    assert.deepEqual(afterAlice.nextEligibleSignerIds, [bobId]);
    assert.equal(smtp.messages.length, 2);

    // Status regression on Alice rejected (even with manageKey)
    const reg = await fetch(`${base}/sign-requests/${id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signerId: aliceId, action: "viewed", manageKey: created.manageKey }),
    });
    assert.equal(reg.status, 409);

    // Bob signs -> envelope completes with signedSha256
    const bobSign = await fetch(`${base}/sign-requests/${id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        signerId: bobId,
        action: "signed",
        token: created.signerTokens[bobId],
        signedSha256: "c".repeat(64),
      }),
    });
    assert.equal(bobSign.status, 200);
    const done = (await bobSign.json()) as { envelope: { status: string; signedSha256?: string }; nextEligibleSignerIds: string[] };
    assert.equal(done.envelope.status, "completed");
    assert.equal(done.envelope.signedSha256, "c".repeat(64));
    assert.equal(done.nextEligibleSignerIds.length, 0);

    // GET /open/sign renders secure HTML handoff page
    const pageRes = await fetch(`${base}/open/sign?reqId=${encodeURIComponent(id)}&signer=bob%40firm.example`);
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers.get("x-frame-options"), "DENY");
    assert.ok((pageRes.headers.get("content-security-policy") ?? "").includes("default-src 'none'"));
    const html = await pageRes.text();
    assert.ok(html.includes("Steel Shop Drawings"));
    assert.ok(html.includes("amalgative-redline://sign?"));

    // Admin list returns envelope
    const listRes = (await (await fetch(`${base}/sign-requests`, { headers: admin })).json()) as {
      requests: { id: string }[];
    };
    assert.equal(listRes.requests.some((r) => r.id === id), true);

    // Delete without manageKey refused, with manageKey succeeds
    const badDel = await fetch(`${base}/sign-requests/${id}`, { method: "DELETE" });
    assert.equal(badDel.status, 403);
    const okDel = await fetch(`${base}/sign-requests/${id}`, {
      method: "DELETE",
      headers: { "x-manage-key": created.manageKey },
    });
    assert.equal(okDel.status, 200);
    assert.equal((await fetch(`${base}/sign-requests/${id}`)).status, 404);
  } finally {
    await server.close();
    await smtp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
