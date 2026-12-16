/**
 * Huddle email WIRED INTO the server — `docs/HUDDLE.md` §A9.1. `mail.test.ts` proves the
 * module; this proves the server boots it, refuses a bad setting, and exposes the admin
 * test-send behind the admin token and nowhere else.
 *
 * ⚠ No real mail: the "on" case points at a port nothing listens on, so a send reaches
 * the transport and fails there — which is what proves the route calls it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-tests";
const PASSWORD = "s3cret-smtp-pw";

function config(dataDir: string, over: Partial<SelfHostedConfig> = {}): SelfHostedConfig {
  return {
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true,
    joinCode: "", adminToken: ADMIN, maxRooms: 0, maxMembersPerRoom: 50,
    tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
    ...over,
  };
}

async function withServer(over: Partial<SelfHostedConfig>, fn: (http: string) => Promise<void>): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-mail-"));
  let s: Awaited<ReturnType<typeof startSelfHostedServer>> | undefined;
  try {
    s = await startSelfHostedServer(config(dataDir, over));
    await fn(s.url.replace(/^ws/, "http"));
  } finally {
    await s?.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function deadPort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

const sendTest = (http: string, to: unknown, auth?: string) =>
  fetch(`${http}/admin/mail/test`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify({ to }),
  });

test("⚠⚠ the test-send is ADMIN ONLY — it is the one mail path that takes an address from a request", { timeout: 30_000 }, async () => {
  await withServer({}, async (http) => {
    assert.equal((await sendTest(http, "bo@firm.example")).status, 401);
    assert.equal((await sendTest(http, "bo@firm.example", "Bearer not-the-token")).status, 401);
    assert.equal((await fetch(`${http}/admin/mail`)).status, 401);
  });
});

test("mail OFF: the server boots, says so, and a test-send answers 503 rather than pretending", { timeout: 30_000 }, async () => {
  await withServer({}, async (http) => {
    const st = await (await fetch(`${http}/admin/mail`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as { enabled: boolean; status: string };
    assert.equal(st.enabled, false);
    assert.match(st.status, /email: off/);
    const r = await sendTest(http, "bo@firm.example", `Bearer ${ADMIN}`);
    assert.equal(r.status, 503);
    assert.equal(((await r.json()) as { reason: string }).reason, "off");
  });
});

test("mail ON: a test-send reaches the transport, and a non-address is refused before it", { timeout: 30_000 }, async () => {
  const port = await deadPort();
  await withServer({ smtpUrl: `smtp://127.0.0.1:${port}`, mailFrom: "huddle@firm.example" }, async (http) => {
    const st = await (await fetch(`${http}/admin/mail`, { headers: { authorization: `Bearer ${ADMIN}` } })).json() as { enabled: boolean; status: string };
    assert.equal(st.enabled, true);
    const refused = await sendTest(http, "a@x.example, b@y.example", `Bearer ${ADMIN}`);
    assert.equal(refused.status, 400, "⚠⚠ two recipients in one string must be refused, not relayed");
    const r = await sendTest(http, "bo@firm.example", `Bearer ${ADMIN}`);
    assert.equal(r.status, 502, "the send never reached the transport — the route is not wired to the mailer");
    assert.equal(((await r.json()) as { reason: string }).reason, "failed");
  });
});

test("⚠⚠ a bad mail setting REFUSES the boot, and the refusal never carries the SMTP password", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-huddle-mail-bad-"));
  try {
    /* Credentials but no From — and a malformed public URL: both reported, together. */
    await assert.rejects(
      startSelfHostedServer(config(dataDir, { smtpUrl: `smtps://relay:${PASSWORD}@mail.firm.example:465`, mailFrom: "", publicUrl: "not a url" })),
      (e: Error) => {
        assert.match(e.message, /email settings are invalid/);
        assert.ok(!e.message.includes(PASSWORD), "⚠⚠⚠ the boot error printed the SMTP password");
        assert.ok(e.message.split("\n  - ").length >= 3, `every problem at once, got: ${e.message}`);
        return true;
      },
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("⚠ the status the admin page shows never carries the SMTP password", { timeout: 30_000 }, async () => {
  const port = await deadPort();
  await withServer({ smtpUrl: `smtp://relay:${PASSWORD}@127.0.0.1:${port}`, mailFrom: "huddle@firm.example" }, async (http) => {
    const text = await (await fetch(`${http}/admin/mail`, { headers: { authorization: `Bearer ${ADMIN}` } })).text();
    assert.ok(!text.includes(PASSWORD), "⚠⚠⚠ /admin/mail leaked the SMTP password");
    assert.match(text, /as relay/);
  });
});
