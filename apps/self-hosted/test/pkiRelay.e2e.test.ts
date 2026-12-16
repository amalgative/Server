/**
 * Web PKI CORS relay tests (`src/pkiRelay.ts` + `src/server.ts`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startSelfHostedServer } from "../src/server.ts";
import { createPkiRelayHandler } from "../src/pkiRelay.ts";

const ADMIN = "admin-token-pki-tests";

async function withServer(
  fn: (http: string) => Promise<void>,
  over: Partial<Parameters<typeof startSelfHostedServer>[0]> = {},
): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-pki-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    licenseKey: undefined,
    licensePubKey: undefined,
    dev: true,
    joinCode: "",
    adminToken: ADMIN,
    maxRooms: 0,
    maxMembersPerRoom: 50,
    tlsCertPath: undefined,
    tlsKeyPath: undefined,
    allowlistOnly: false,
    workspaceId: "wsp_pki",
    ...over,
  });
  try {
    await fn(server.url.replace(/^ws/, "http"));
  } finally {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test("PKI relay is disabled by default (404 on /pki/* and /*)", async () => {
  await withServer(async (http) => {
    assert.equal((await fetch(`${http}/pki/ocsp`, { method: "POST" })).status, 404);
    assert.equal((await fetch(`${http}/ocsp`, { method: "POST" })).status, 404);
    const info = (await (await fetch(`${http}/info`)).json()) as { pkiRelay?: { enabled: boolean } };
    assert.deepEqual(info.pkiRelay, { enabled: false });
  });
});

test("PKI relay when enabled enforces CORS, methods, and SSRF target blocking over HTTP", async () => {
  await withServer(
    async (http) => {
      const info = (await (await fetch(`${http}/info`)).json()) as { pkiRelay?: { enabled: boolean } };
      assert.deepEqual(info.pkiRelay, { enabled: true });

      const st = (await (await fetch(`${http}/admin/state`, { headers: { authorization: `Bearer ${ADMIN}` } })).json()) as {
        pkiRelay?: { enabled: boolean; origin: string; path: string };
      };
      assert.deepEqual(st.pkiRelay, { enabled: true, origin: "https://redline.example", path: "/pki" });

      const pre = await fetch(`${http}/pki/ocsp`, { method: "OPTIONS" });
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get("access-control-allow-origin"), "https://redline.example");
      assert.equal(pre.headers.get("access-control-allow-credentials"), null);

      const wrongMethod = await fetch(`${http}/pki/ocsp?target=https://ocsp.example.com`, { method: "GET" });
      assert.equal(wrongMethod.status, 405);

      const missingTarget = await fetch(`${http}/pki/crl`);
      assert.equal(missingTarget.status, 400);

      const ssrfTargets = [
        "http://127.0.0.1:8080/x",
        "http://localhost/x",
        "http://sub.localhost/x",
        "http://printer.local/x",
        "http://metadata.internal/x",
        "http://10.0.0.1/x",
        "http://169.254.169.254/latest/meta-data/",
        "http://172.16.5.4/x",
        "http://192.168.1.1/x",
        "http://100.64.0.1/x",
        "http://[::1]/x",
        "http://[fe80::1]/x",
        "http://[fc00::1]/x",
        "http://[::ffff:127.0.0.1]/x",
        "http://[::ffff:7f00:1]/x",
        "http://0x7f000001/x",
        "http://2130706433/x",
        "file:///etc/passwd",
        "https://user:pass@ocsp.example.com/",
      ];
      for (const target of ssrfTargets) {
        const res = await fetch(`${http}/pki/crl?target=${encodeURIComponent(target)}`);
        assert.equal(res.status, 400, `expected 400 SSRF block for ${target}, got ${res.status}`);
      }
    },
    { pkiRelay: true, pkiRelayOrigin: "https://redline.example" },
  );
});

test("PKI relay forwards /tsa, /ocsp, /crl, /aia, blocks DNS rebinding, redirects to private IPs, and caps sizes", async () => {
  let hopCount = 0;
  let fetchCalled = false;
  const seen: { url: string; method: string; contentType: string | null; body: Uint8Array }[] = [];

  const handler = createPkiRelayHandler({
    origin: "*",
    lookup: async (hostname) => {
      if (hostname === "rebind.example.com") return [{ address: "127.0.0.1", family: 4 }];
      if (hostname === "rebind6.example.com") return [{ address: "fe80::1", family: 6 }];
      return [{ address: "93.184.216.34", family: 4 }];
    },
    fetchFn: async (input, init) => {
      fetchCalled = true;
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body ? new Uint8Array(init.body as Uint8Array) : new Uint8Array(0);
      seen.push({ url, method, contentType: headers.get("content-type"), body });

      if (url.includes("/redir-private")) {
        return new Response(null, { status: 302, headers: { location: "http://10.0.0.5/secret" } });
      }
      if (url.includes("/redir-loop")) {
        hopCount += 1;
        return new Response(null, { status: 302, headers: { location: `https://ca.example.com/redir-loop?h=${hopCount}` } });
      }
      if (url.includes("/redir-ok")) {
        return new Response(null, { status: 302, headers: { location: "https://ca.example.com/final.crl" } });
      }
      if (url.includes("/huge")) {
        return new Response(new Uint8Array(600 * 1024), { status: 200, headers: { "content-type": "application/pkix-cert" } });
      }
      if (url.includes("/tsa")) {
        return new Response(Uint8Array.from([1, 2, 3, 4]), { status: 200, headers: { "content-type": "application/timestamp-reply" } });
      }
      if (url.includes("/ocsp")) {
        return new Response(Uint8Array.from([5, 6, 7]), { status: 200, headers: { "content-type": "application/ocsp-response" } });
      }
      return new Response(Uint8Array.from([9, 8, 7]), { status: 200, headers: { "content-type": "application/pkix-crl" } });
    },
  });

  const srv = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    void handler(req, res, url).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("not found");
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // DNS rebinding blocked before fetch
    fetchCalled = false;
    assert.equal((await fetch(`${base}/pki/crl?target=${encodeURIComponent("https://rebind.example.com/a.crl")}`)).status, 400);
    assert.equal((await fetch(`${base}/pki/crl?target=${encodeURIComponent("https://rebind6.example.com/a.crl")}`)).status, 400);
    assert.equal(fetchCalled, false, "SSRF DNS check must block before upstream fetch");

    // TSA POST
    const tsaRes = await fetch(`${base}/pki/tsa?target=${encodeURIComponent("https://tsa.example.com/tsa")}`, {
      method: "POST",
      body: Uint8Array.from([10, 20, 30]),
    });
    assert.equal(tsaRes.status, 200);
    assert.equal(tsaRes.headers.get("content-type"), "application/timestamp-reply");
    assert.equal(tsaRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(new Uint8Array(await tsaRes.arrayBuffer()), Uint8Array.from([1, 2, 3, 4]));
    assert.equal(seen.at(-1)?.contentType, "application/timestamp-query");

    // OCSP POST via root alias
    const ocspRes = await fetch(`${base}/ocsp?target=${encodeURIComponent("https://ocsp.example.com/ocsp")}`, {
      method: "POST",
      body: Uint8Array.from([40, 50]),
    });
    assert.equal(ocspRes.status, 200);
    assert.equal(ocspRes.headers.get("content-type"), "application/ocsp-response");
    assert.equal(seen.at(-1)?.contentType, "application/ocsp-request");

    // Redirect to public URL succeeds
    const crlRes = await fetch(`${base}/pki/crl?target=${encodeURIComponent("https://ca.example.com/redir-ok")}`);
    assert.equal(crlRes.status, 200);
    assert.deepEqual(new Uint8Array(await crlRes.arrayBuffer()), Uint8Array.from([9, 8, 7]));

    // Redirect to private IP fails 400
    const redirPriv = await fetch(`${base}/pki/aia?target=${encodeURIComponent("https://ca.example.com/redir-private")}`);
    assert.equal(redirPriv.status, 400);

    // Too many redirects fails 502
    hopCount = 0;
    const redirLoop = await fetch(`${base}/pki/aia?target=${encodeURIComponent("https://ca.example.com/redir-loop")}`);
    assert.equal(redirLoop.status, 502);

    // Oversized request (> 64 KiB) -> 413
    const bigReq = await fetch(`${base}/pki/ocsp?target=${encodeURIComponent("https://ocsp.example.com/ocsp")}`, {
      method: "POST",
      body: new Uint8Array(70 * 1024),
    });
    assert.equal(bigReq.status, 413);

    // Oversized upstream response (> 512 KiB on /aia) -> 502
    const bigRes = await fetch(`${base}/pki/aia?target=${encodeURIComponent("https://ca.example.com/huge")}`);
    assert.equal(bigRes.status, 502);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
