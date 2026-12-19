import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION } from "@amalgative/protocol";
import { loadConfig } from "../src/config.ts";
import { startSelfHostedServer } from "../src/server.ts";

function connectWs(url: string): Promise<{ ws: WebSocket; msgs: Record<string, unknown>[]; send(m: unknown): void; waitFor(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs: Record<string, unknown>[] = [];
    const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; done: (m: Record<string, unknown>) => void }> = [];
    ws.on("message", (raw) => {
      const parsed = JSON.parse(String(raw)) as Record<string, unknown>;
      msgs.push(parsed);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.pred(parsed)) {
          const w = waiters.splice(i, 1)[0]!;
          w.done(parsed);
        }
      }
    });
    ws.on("open", () => {
      resolve({
        ws,
        msgs,
        send: (m) => ws.send(JSON.stringify(m)),
        waitFor: (pred) => {
          const hit = msgs.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error(`ws waitFor timeout; saw: ${JSON.stringify(msgs)}`)), 4000);
            waiters.push({ pred, done: (m) => { clearTimeout(t); res(m); } });
          });
        },
      });
    });
    ws.on("error", reject);
  });
}

test("resumable upload survives a full server restart with intact offset and SHA-256", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "amed-soak-restart-"));
  const dataDir = join(tmpDir, "data");
  const env = {
    AMED_SERVER_HOST: "127.0.0.1",
    AMED_SERVER_PORT: "0",
    AMED_DATA_DIR: dataDir,
    AMED_ADMIN_TOKEN: "soak-admin",
    AMED_HOST_CODE: "soak-host",
    AMED_DEV: "1",
  };

  let s1 = await startSelfHostedServer(loadConfig(env));
  let s2: Awaited<ReturnType<typeof startSelfHostedServer>> | null = null;
  try {
    const http1 = s1.url.replace(/^ws/, "http");
    const pr = (await (
      await fetch(`${http1}/planrooms`, {
        method: "POST",
        headers: { authorization: "Bearer soak-admin", "content-type": "application/json" },
        body: JSON.stringify({ title: "Restart PR", identity: "lead@firm.example", hostCode: "soak-host" }),
      })
    ).json()) as { planroomId: string; code: string; hostKey: string };
    const jr = (await (
      await fetch(`${http1}/planrooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pr.code, identity: "lead@firm.example", hostKey: pr.hostKey }),
      })
    ).json()) as { ticket: string };

    const bytes = new Uint8Array(150_000);
    bytes.set(new TextEncoder().encode("%PDF-1.7\n"), 0);
    for (let i = 16; i < bytes.length; i += 31) bytes[i] = i % 253;
    const sha256 = createHash("sha256").update(bytes).digest("hex");

    const init = (await (
      await fetch(`${http1}/uploads`, {
        method: "POST",
        headers: { authorization: `Bearer ${jr.ticket}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "planroom", targetId: pr.planroomId, sha256, totalBytes: bytes.byteLength, name: "restart-test.pdf" }),
      })
    ).json()) as { uploadId: string };
    assert.ok(init.uploadId);

    const mid = 70_000;
    const p1 = await fetch(`${http1}/uploads/${init.uploadId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${jr.ticket}`, "content-type": "application/octet-stream", "x-upload-offset": "0" },
      body: bytes.slice(0, mid),
    });
    assert.equal(p1.status, 200);

    // Check admin visibility while active
    const adminList = (await (
      await fetch(`${http1}/admin/uploads`, { headers: { authorization: "Bearer soak-admin" } })
    ).json()) as { uploads: Array<{ uploadId: string; offset: number; totalBytes: number }> };
    assert.equal(adminList.uploads.length, 1);
    assert.equal(adminList.uploads[0]!.offset, mid);

    await s1.close();

    // Restart on same dataDir
    s2 = await startSelfHostedServer(loadConfig(env));
    const http2 = s2.url.replace(/^ws/, "http");
    const probe = (await (
      await fetch(`${http2}/uploads/${init.uploadId}`, { headers: { authorization: `Bearer ${jr.ticket}` } })
    ).json()) as { offset: number; totalBytes: number };
    assert.equal(probe.offset, mid);
    assert.equal(probe.totalBytes, bytes.byteLength);

    const p2 = await fetch(`${http2}/uploads/${init.uploadId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${jr.ticket}`, "content-type": "application/octet-stream", "x-upload-offset": String(mid) },
      body: bytes.slice(mid),
    });
    assert.equal(p2.status, 200);

    const commit = await fetch(`${http2}/uploads/${init.uploadId}/commit`, {
      method: "POST",
      headers: { authorization: `Bearer ${jr.ticket}` },
    });
    assert.equal(commit.status, 201);
    const committed = (await commit.json()) as { pdfHash?: string };
    assert.equal(committed.pdfHash, sha256);

    const afterList = (await (
      await fetch(`${http2}/admin/uploads`, { headers: { authorization: "Bearer soak-admin" } })
    ).json()) as { uploads: unknown[] };
    assert.equal(afterList.uploads.length, 0);
  } finally {
    await s2?.close().catch(() => {});
    await s1.close().catch(() => {});
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AMED_MAX_STORAGE_MB rejects oversized upload with 413 while admin abort clears staged uploads", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "amed-soak-quota-"));
  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: join(tmpDir, "data"),
      AMED_ADMIN_TOKEN: "quota-admin",
      AMED_HOST_CODE: "quota-host",
      AMED_MAX_STORAGE_MB: "1",
      AMED_DEV: "1",
    }),
  );
  try {
    const httpBase = server.url.replace(/^ws/, "http");
    const pr = (await (
      await fetch(`${httpBase}/planrooms`, {
        method: "POST",
        headers: { authorization: "Bearer quota-admin", "content-type": "application/json" },
        body: JSON.stringify({ title: "Quota PR", identity: "lead@firm.example", hostCode: "quota-host" }),
      })
    ).json()) as { planroomId: string; code: string; hostKey: string };
    const jr = (await (
      await fetch(`${httpBase}/planrooms/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: pr.code, identity: "lead@firm.example", hostKey: pr.hostKey }),
      })
    ).json()) as { ticket: string };

    // Exceeds 1 MB quota cap -> 413
    const over = await fetch(`${httpBase}/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${jr.ticket}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "planroom",
        targetId: pr.planroomId,
        sha256: "a".repeat(64),
        totalBytes: 2 * 1024 * 1024,
        name: "too-big.pdf",
      }),
    });
    assert.equal(over.status, 413);

    // Small upload allowed, then aborted via admin DELETE /admin/uploads/:id
    const ok = await fetch(`${httpBase}/uploads`, {
      method: "POST",
      headers: { authorization: `Bearer ${jr.ticket}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "planroom",
        targetId: pr.planroomId,
        sha256: "b".repeat(64),
        totalBytes: 1024,
        name: "small.pdf",
      }),
    });
    assert.equal(ok.status, 201);
    const { uploadId } = (await ok.json()) as { uploadId: string };

    const del = await fetch(`${httpBase}/admin/uploads/${uploadId}`, {
      method: "DELETE",
      headers: { authorization: "Bearer quota-admin" },
    });
    assert.equal(del.status, 200);
    const gone = await fetch(`${httpBase}/uploads/${uploadId}`, {
      headers: { authorization: `Bearer ${jr.ticket}` },
    });
    assert.equal(gone.status, 404);
  } finally {
    await server.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("admin sign-requests, /open/resource deep links, and outbound webhooks for draft & sign-requests work live", async () => {
  const received: Array<{ event: string; target: string }> = [];
  const hookSrv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { event: string; target: string };
        received.push({ event: body.event, target: body.target });
      } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => hookSrv.listen(0, "127.0.0.1", r));
  const hookAddr = hookSrv.address() as { port: number };
  const hookUrl = `http://127.0.0.1:${hookAddr.port}/hook`;

  const tmpDir = mkdtempSync(join(tmpdir(), "amed-soak-hooks-"));
  const server = await startSelfHostedServer(
    loadConfig({
      AMED_SERVER_HOST: "127.0.0.1",
      AMED_SERVER_PORT: "0",
      AMED_DATA_DIR: join(tmpDir, "data"),
      AMED_ADMIN_TOKEN: "hook-admin",
      AMED_HOST_CODE: "hook-host",
      AMED_DEV: "1",
    }),
  );
  try {
    const httpBase = server.url.replace(/^ws/, "http");
    const admin = { authorization: "Bearer hook-admin", "content-type": "application/json" };

    // 1. /info deepLinks & /open/resource HTML
    const info = (await (await fetch(`${httpBase}/info`)).json()) as {
      deepLinks?: { enabled: boolean; openPath: string; scheme: string };
    };
    assert.equal(info.deepLinks?.enabled, true);
    assert.equal(info.deepLinks?.openPath, "/open/resource");
    assert.equal(info.deepLinks?.scheme, "amalgative://open");

    const openHtml = await (await fetch(`${httpBase}/open/resource?kind=draft_space&id=dr-123&label=Site+Plan`)).text();
    assert.match(openHtml, /amalgative:\/\/open\?/);
    assert.match(openHtml, /amalgative-draft:\/\/open\?/);
    assert.match(openHtml, /Site Plan/);

    const badOpen = await fetch(`${httpBase}/open/resource?kind=bogus&id=x`);
    assert.equal(badOpen.status, 400);

    // 2. Register webhook subscribed to draft & signrequest events
    const wh = await fetch(`${httpBase}/admin/webhooks`, {
      method: "POST",
      headers: admin,
      body: JSON.stringify({
        url: hookUrl,
        events: ["draft.branch", "draft.push", "signrequest.created", "signrequest.completed", "signrequest.deleted"],
      }),
    });
    assert.equal(wh.status, 201);

    // 3. Sign request lifecycle + admin list/delete
    const srRes = (await (
      await fetch(`${httpBase}/sign-requests`, {
        method: "POST",
        headers: admin,
        body: JSON.stringify({
          title: "Webhook Envelope",
          documentName: "plan.pdf",
          documentSha256: "c".repeat(64),
          createdBy: "lead@firm.example",
          routingOrder: "parallel",
          signers: [{ name: "Alice", email: "alice@firm.example", role: "SE" }],
        }),
      })
    ).json()) as { envelope: { id: string; signers: Array<{ id: string }> }; signerTokens: Record<string, string> };

    const adminSr = (await (await fetch(`${httpBase}/admin/sign-requests`, { headers: admin })).json()) as {
      requests: Array<{ id: string }>;
    };
    assert.equal(adminSr.requests.length, 1);

    const sid = srRes.envelope.signers[0]!.id;
    const ev = await fetch(`${httpBase}/sign-requests/${srRes.envelope.id}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signerId: sid, action: "signed", token: srRes.signerTokens[sid] }),
    });
    assert.equal(ev.status, 200);

    const delSr = await fetch(`${httpBase}/admin/sign-requests/${srRes.envelope.id}`, {
      method: "DELETE",
      headers: admin,
    });
    assert.equal(delSr.status, 200);

    // 4. Draft branch + push over WebSocket emit webhooks
    const c = await connectWs(server.url);
    c.send({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      schemaVersion: SCHEMA_VERSION,
      product: "draft",
      room: "doc:hook-cad/sheet-1",
      clientId: "cad-1",
      token: server.createRoomCode("doc:hook-cad/sheet-1"),
      presence: { name: "Alice", color: "#08c" },
    });
    await c.waitFor((m) => m.t === "welcome");
    c.send({ t: "draftBranch", name: "alt-1", from: "main", forkSeq: 0 });
    await c.waitFor((m) => m.t === "draftBranches");
    c.send({
      t: "draftPush",
      branch: "alt-1",
      deltas: [{ seq: 1, parentSeq: 0, ts: Date.now(), author: "cad-1", ops: [{ k: "add", id: "e1", entity: { type: "line", x1: 0, y1: 0, x2: 10, y2: 0 } }] }],
    });
    await c.waitFor((m) => m.t === "draftLog" || m.t === "draftAck" || m.t === "draftRefused" || m.t === "error");
    c.ws.close();

    // Give async loopback webhook deliveries a moment to land
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      const evNames = new Set(received.map((r) => r.event));
      if (
        evNames.has("signrequest.created") &&
        evNames.has("signrequest.completed") &&
        evNames.has("signrequest.deleted") &&
        evNames.has("draft.branch")
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const evNames = new Set(received.map((r) => r.event));
    assert.ok(evNames.has("signrequest.created"), `missing signrequest.created; got ${[...evNames]}`);
    assert.ok(evNames.has("signrequest.completed"), `missing signrequest.completed; got ${[...evNames]}`);
    assert.ok(evNames.has("signrequest.deleted"), `missing signrequest.deleted; got ${[...evNames]}`);
    assert.ok(evNames.has("draft.branch"), `missing draft.branch; got ${[...evNames]}`);
  } finally {
    await server.close();
    await new Promise<void>((r) => hookSrv.close(() => r()));
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
