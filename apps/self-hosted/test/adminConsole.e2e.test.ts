/**
 * The admin console's Huddle and Plan Room controls (`src/admin.html`) — the routes it
 * calls, over REAL HTTP and REAL WebSockets against a real self-hosted server.
 *
 * - ⚠⚠ The admin's DELETE is the host's delete without the host key: the same purge, so
 *   live connections are dropped with `huddle_purged` and every late visitor gets `410`,
 *   never "not found". Without it, a Huddle whose host is gone and whose retention says
 *   "keep until I delete it" could never end.
 * - `sharedHostCode` says WHETHER `AMED_HOST_CODE` is set, never the code.
 * - ⚠ Re-issuing a personal host code REPLACES the old one — the page says so.
 * - ⚠⚠ Every `/admin` route the PAGE calls exists and takes the method the page sends.
 *   The page is a string the server serves; nothing else would notice a route renamed
 *   under it. And the page never persists the token beyond the tab, nor puts it in a URL.
 * - ⚠ The /admin preflight names every method the page uses (the /admin PUT lesson:
 *   a preflight test once passed while the method it omitted blocked a whole feature).
 *
 * The page itself is driven in a real browser by `tools/admin-probe.mjs`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, SCHEMA_VERSION, type ServerMsg } from "@amalgative/protocol";
import { startSelfHostedServer } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-tests";
const PDF = Buffer.from("%PDF-1.4\n% a drawing\n%%EOF\n", "latin1");
const openSockets = new Set<WebSocket>();
const auth = { authorization: `Bearer ${ADMIN}` };

async function withServer(fn: (s: { http: string; ws: string }) => Promise<void>, over: Partial<SelfHostedConfig> = {}): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "amed-admin-console-"));
  const server = await startSelfHostedServer({
    host: "127.0.0.1", port: 0, dataDir, licenseKey: undefined, licensePubKey: undefined, dev: true, joinCode: "", adminToken: ADMIN,
    maxRooms: 0, maxMembersPerRoom: 50, tlsCertPath: undefined, tlsKeyPath: undefined, allowlistOnly: false, workspaceId: "wsp_test", hostCode: "",
    ...over,
  });
  try {
    await fn({ http: server.url.replace(/^ws/, "http"), ws: server.url });
  } finally {
    for (const w of openSockets) w.terminate();
    openSockets.clear();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const r = await fetch(url, {
    method, headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let parsed: unknown = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, body: parsed };
}

function client(wsUrl: string, room: string, token: string) {
  const frames: ServerMsg[] = [];
  const ws = new WebSocket(wsUrl);
  openSockets.add(ws);
  ws.on("message", (d) => frames.push(JSON.parse(d.toString()) as ServerMsg));
  const opened = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, schemaVersion: SCHEMA_VERSION, room, clientId: "A", token, presence: { name: "A", color: "#08f" } }));
      res();
    });
  });
  const waitFor = async (pred: (m: ServerMsg) => boolean, ms = 3000): Promise<ServerMsg> => {
    const until = Date.now() + ms;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) return hit;
      if (Date.now() > until) throw new Error(`no matching frame; saw ${JSON.stringify(frames)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const closed = new Promise<void>((r) => ws.once("close", () => r()));
  return { opened, waitFor, closed };
}

test("⚠⚠ the ADMIN deletes a Huddle: the host's purge — live connections dropped with huddle_purged, everything answers 410", { timeout: 30_000 }, async () => {
  await withServer(async ({ http, ws }) => {
    const h = (await call("POST", `${http}/huddles`, { title: "Level 3", identity: "ann@x", mode: "open", openRole: "markup" }, auth)).body;
    const host = (await call("POST", `${http}/huddles/join`, { code: h.code, identity: "ann@x", hostKey: h.hostKey })).body.ticket as string;
    const up = await fetch(`${http}/huddles/${h.huddleId}/documents/a-101?name=a-101.pdf`, { method: "PUT", headers: { authorization: `Bearer ${host}` }, body: PDF });
    assert.equal(up.status, 201);
    const ticket = (await call("POST", `${http}/huddles/join`, { code: h.code, identity: "bo@x" })).body.ticket as string;
    const A = client(ws, `doc:${h.huddleId}/a-101`, ticket);
    await A.opened;
    await A.waitFor((m) => m.t === "welcome");

    assert.equal((await call("POST", `${http}/admin/huddles/${h.huddleId}/delete`, {})).status, 401, "⚠⚠⚠ anyone could delete a Huddle");
    assert.equal((await call("POST", `${http}/admin/huddles/${h.huddleId}/delete`, {}, { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await call("GET", `${http}/admin/huddles/${h.huddleId}/delete`, undefined, auth)).status, 405, "a GET must never delete");
    assert.equal((await call("GET", `${http}/huddles/${h.huddleId}/documents/a-101/pdf`, undefined, { authorization: `Bearer ${host}` })).status, 200, "the Huddle went before the admin deleted it");

    const del = await call("POST", `${http}/admin/huddles/${h.huddleId}/delete`, {}, auth);
    assert.deepEqual([del.status, del.body], [200, { huddleId: h.huddleId, purged: true }]);
    assert.match(JSON.stringify(await A.waitFor((m) => m.t === "error")), /huddle_purged/, "a live attendee was not told the Huddle was deleted");
    await A.closed;

    /* ⚠ A TOMBSTONE, like the host's delete: the right code answers 410, not "bad code". */
    assert.equal((await call("POST", `${http}/huddles/join`, { code: h.code, identity: "bo@x" })).status, 410);
    assert.equal((await call("GET", `${http}/huddles/${h.huddleId}/documents/a-101/pdf`, undefined, { authorization: `Bearer ${host}` })).status, 410, "the drawing outlived the delete");
    const listed = (await call("GET", `${http}/admin/huddles`, undefined, auth)).body.huddles as { huddleId: string; state: string; purgeAt?: number }[];
    const row = listed.find((x) => x.huddleId === h.huddleId);
    assert.equal(row?.state, "purged");
    assert.equal(typeof row?.purgeAt, "number", "the list cannot say WHEN it was deleted");

    assert.deepEqual((await call("POST", `${http}/admin/huddles/${h.huddleId}/delete`, {}, auth)).status, 410, "a second delete must say it is already gone");
    assert.equal((await call("POST", `${http}/admin/huddles/h-aaaaaaaaaaaaaaaa/delete`, {}, auth)).status, 404);
    /* ⚠ The re-key of a deleted Huddle is refused too — a tombstone has no host. */
    assert.equal((await call("POST", `${http}/admin/huddles/${h.huddleId}/rekey`, {}, auth)).status, 410);
  });
});

test("⚠⚠ the ADMIN deletes a Plan Room: the host's delete — a tombstone that answers 410, and a second delete says so", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const c = (await call("POST", `${http}/planrooms`, { title: "Tower A", identity: "ann@x", mode: "open" }, auth)).body;
    assert.match(c.planroomId, /^pr-/);
    assert.equal((await call("POST", `${http}/planrooms/join`, { code: c.code, identity: "bo@x" })).status, 200);

    assert.equal((await call("POST", `${http}/admin/planrooms/${c.planroomId}/delete`, {})).status, 401, "⚠⚠⚠ anyone could delete a Plan Room");
    assert.equal((await call("GET", `${http}/admin/planrooms/${c.planroomId}/delete`, undefined, auth)).status, 405, "a GET must never delete");
    const del = await call("POST", `${http}/admin/planrooms/${c.planroomId}/delete`, {}, auth);
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    assert.equal((await call("POST", `${http}/planrooms/join`, { code: c.code, identity: "bo@x" })).status, 410);
    const listed = (await call("GET", `${http}/admin/planrooms`, undefined, auth)).body.planrooms as { planroomId: string; state: string; deletedAt?: number }[];
    const row = listed.find((x) => x.planroomId === c.planroomId);
    assert.equal(row?.state, "deleted");
    assert.equal(typeof row?.deletedAt, "number");
    assert.equal((await call("POST", `${http}/admin/planrooms/${c.planroomId}/delete`, {}, auth)).status, 410);
    assert.equal((await call("POST", `${http}/admin/planrooms/pr-aaaaaaaaaaaaaaaa/delete`, {}, auth)).status, 404);
  });
});

test("the host list says WHETHER a shared host code is set — never the code", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const r = await call("GET", `${http}/admin/huddle-hosts`, undefined, auth);
    assert.equal(r.body.sharedHostCode, true);
    assert.doesNotMatch(JSON.stringify(r.body), /SHARED-SECRET-CODE/, "⚠⚠⚠ the admin listing leaked the shared host code");
  }, { hostCode: "SHARED-SECRET-CODE" });
  await withServer(async ({ http }) => {
    assert.equal((await call("GET", `${http}/admin/huddle-hosts`, undefined, auth)).body.sharedHostCode, false);
  });
});

test("⚠ re-issuing a personal host code REPLACES the old one; removing the host refuses their code", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const first = (await call("POST", `${http}/admin/huddle-hosts`, { identity: "cy@x" }, auth)).body.code as string;
    const second = (await call("POST", `${http}/admin/huddle-hosts`, { identity: "cy@x" }, auth)).body.code as string;
    assert.notEqual(first, second);
    assert.equal((await call("POST", `${http}/huddles`, { title: "x", identity: "cy@x", hostCode: first })).status, 403, "⚠ the OLD personal code still works after a re-issue — the page says it does not");
    assert.equal((await call("POST", `${http}/huddles`, { title: "x", identity: "cy@x", hostCode: second })).status, 201);
    assert.equal((await call("POST", `${http}/admin/huddle-hosts/remove`, { identity: "cy@x" }, auth)).status, 200);
    assert.equal((await call("POST", `${http}/huddles`, { title: "x", identity: "cy@x", hostCode: second })).status, 403, "a removed host could still start a Huddle");
  });
});

test("⚠ the /admin preflight names every method the admin page uses", { timeout: 30_000 }, async () => {
  const page = readFileSync(new URL("../src/admin.html", import.meta.url), "utf8");
  const used = new Set(["GET", ...[...page.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1]!)]);
  await withServer(async ({ http }) => {
    const pre = await fetch(`${http}/admin/huddles/h-aaaaaaaaaaaaaaaa/delete`, { method: "OPTIONS", headers: { origin: "https://admin.example", "access-control-request-method": "POST" } });
    assert.equal(pre.status, 204);
    const methods = (pre.headers.get("access-control-allow-methods") ?? "").split(/,\s*/);
    for (const m of used) assert.ok(methods.includes(m), `⚠ the /admin preflight omits ${m}, which the admin page sends`);
    assert.equal(pre.headers.get("access-control-allow-credentials"), null);
  });
});

/**
 * ⚠⚠ The page's routes, read out of the page. Every `api("/admin/…", { method })` call (and
 * `call(…)`, its reporting wrapper) is sent to a real server with the admin token and must
 * reach a HANDLER: not the router's
 * `404 {error:"not found"}` and not `405`. A handler's own 404 (`{reason: "no such Huddle"}`
 * for the placeholder id) is fine — it proves the route exists.
 */
test("⚠⚠ every /admin route the admin page calls exists, with the method it sends", { timeout: 30_000 }, async () => {
  const page = readFileSync(new URL("../src/admin.html", import.meta.url), "utf8");
  const calls = [...page.matchAll(/\b(?:api|call)\(\s*(["`])(\/admin[^"`]*)\1\s*(?:,\s*\{\s*method:\s*"([A-Z]+)")?/g)].map((m) => ({
    /* A placeholder id of the right SHAPE, so the route's own pattern matches it. */
    path: m[2]!.replace(/\$\{[^}]*\}/g, "ID").replace("/admin/huddles/ID", "/admin/huddles/h-aaaaaaaaaaaaaaaa").replace("/admin/planrooms/ID", "/admin/planrooms/pr-aaaaaaaaaaaaaaaa").replace("/admin/draft-spaces/ID", "/admin/draft-spaces/dr-aaaaaaaaaaaaaaaa").replace("/admin/sign-requests/ID", "/admin/sign-requests/sr_000000000000").replace("/admin/uploads/ID", "/admin/uploads/upl_00000000000000000000").replace("/admin/mail-shares/ID", "/admin/mail-shares/ms_00000000000000000000").replace("/admin/record-workspaces/ID/export", "/admin/record-workspaces/ws-probe/export").replace("/admin/record-portal-links/ID/ID/revoke", "/admin/record-portal-links/ws-probe/rpl_000000000000/revoke"),
    method: m[3] ?? "GET",
  }));
  const paths = new Set(calls.map((c) => `${c.method} ${c.path}`));
  /* The page's Huddle and Plan Room controls, by name — so a regex that silently matched
     nothing cannot pass this test. */
  for (const want of ["GET /admin/huddles", "GET /admin/planrooms", "GET /admin/huddle-hosts", "POST /admin/huddle-hosts", "POST /admin/huddle-hosts/remove", "GET /admin/mail", "POST /admin/mail/test"]) {
    assert.ok(paths.has(want), `the admin page no longer calls ${want} (found: ${[...paths].join(", ")})`);
  }
  assert.ok([...paths].some((p) => /^POST \/admin\/.*\/rekey$/.test(p)), "the admin page has no re-key call");
  assert.ok([...paths].some((p) => /^POST \/admin\/.*\/delete$/.test(p)), "the admin page has no delete call");
  await withServer(async ({ http }) => {
    for (const c of calls) {
      const path = c.path;
      assert.doesNotMatch(path, /ID/, `${path}: a templated route the placeholder did not fill`);
      const r = await call(c.method, `${http}${path}`, c.method === "GET" ? undefined : { identity: "probe@x", to: "nobody@example.invalid", room: "doc:p/d", id: "x", role: "viewer", clientId: "x" }, auth);
      assert.notEqual(r.status, 405, `${c.method} ${path}: the page sends a method the route refuses`);
      assert.ok(!(r.status === 404 && (r.body as { error?: string })?.error === "not found"), `${c.method} ${path}: the page calls a route that does not exist`);
    }
  });
});

test("⚠⚠ the admin page keeps the token to the TAB and out of every URL", () => {
  const page = readFileSync(new URL("../src/admin.html", import.meta.url), "utf8");
  assert.doesNotMatch(page, /localStorage/, "⚠⚠ the admin token (or a host key) would outlive the tab");
  assert.doesNotMatch(page, /[?&]token=|[?&]key=/, "⚠⚠⚠ a secret in a URL is in every log on the way");
  /* The token travels in the Authorization header, and only there. */
  assert.match(page, /authorization:\s*"Bearer " \+ token/);
  /* ⚠ A key or a code the server returned ONCE is never written to storage. */
  const stored = [...page.matchAll(/sessionStorage\.setItem\(\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(stored, ["amed-admin-token"], "the page stores something besides the admin token");
});

test("/info reports adminConfigured status and /admin/state includes server telemetry", { timeout: 30_000 }, async () => {
  await withServer(async ({ http }) => {
    const info = (await call("GET", `${http}/info`)).body;
    assert.equal(info.adminConfigured, false);
    assert.equal(info.license, "Apache-2.0");
  }, { adminToken: "" });

  await withServer(async ({ http }) => {
    const info = (await call("GET", `${http}/info`)).body;
    assert.equal(info.adminConfigured, true);
    assert.deepEqual(info.pkiRelay, { enabled: false });

    const st = await call("GET", `${http}/admin/state`, undefined, auth);
    assert.equal(st.status, 200);
    assert.equal(typeof st.body.startedAt, "number");
    assert.equal(typeof st.body.uptimeMs, "number");
    assert.equal(typeof st.body.clients, "number");
    assert.equal(typeof st.body.storage?.dbBytes, "number");
    assert.equal(typeof st.body.storage?.totalBytes, "number");
    assert.ok(typeof st.body.urls?.local === "string" && st.body.urls.local.startsWith("http://localhost:"));
    assert.equal(st.body.pkiRelay?.enabled, false);
  });
});
