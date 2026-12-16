/**
 * §14.3's published links, driven over real HTTP against a real server.
 *
 * ⚠ **This file exists because a green suite on both sides of a boundary says
 * nothing about the boundary.** The token core and the stores each have their own
 * tests and every one of them passed while nothing served a link at all. The two
 * defects that cost this family real time on 2026-07-30 were both found in the
 * first ten minutes of driving a seam, and neither was visible from either side.
 *
 * ⚠ **Every probe here is the one an ATTACKER would send**, not the one that
 * demonstrates the feature. A test that supplies the right password to a revoked
 * link passes whichever order the checks run in — that mistake was made once
 * already, in `packages/protocol/test/publishedLink.test.ts`, and it is the reason
 * that file's header says what it says.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { SqliteStore } from "@amalgative/storage";
import { startSelfHostedServer, type ServerHandle } from "../src/server.ts";
import type { SelfHostedConfig } from "../src/config.ts";

const ADMIN = "admin-token-for-the-test";

const baseConfig: SelfHostedConfig = {
  host: "127.0.0.1",
  port: 0,
  dataDir: "",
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
  workspaceId: "wsp_test",
};

/** A tiny but genuine PDF header, so nothing here leans on the bytes being empty. */
const PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "utf8");

interface Harness {
  base: string;
  server: ServerHandle;
  dir: string;
}

async function withServer(tag: string, fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/amed-plink-${tag}-${process.pid}`;
  const server = await startSelfHostedServer({ ...baseConfig, dataDir: dir });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await fn({ base, server, dir });
  } finally {
    // ⚠ Teardown in a `finally`: a thrown assertion that skips it leaves the HTTP
    // server holding connections and the whole FILE hangs with no output at all,
    // which is strictly worse than a failure because there is nothing to read.
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Minted {
  id: string;
  token: string;
  path: string;
}

async function mintLink(base: string, over: Record<string, unknown> = {}): Promise<Minted> {
  const res = await fetch(`${base}/admin/links`, {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
    body: JSON.stringify({
      targetId: "sht_1",
      createdBy: "ann@example.test",
      contentType: "application/pdf",
      filename: "Tower programme.pdf",
      bytesBase64: PDF_BYTES.toString("base64"),
      ...over,
    }),
  });
  // ⚠ The body is read ONCE. Putting `await res.text()` in the assertion message
  // consumes it eagerly even when the assertion passes, and the `res.json()` below
  // then fails with "Body has already been read" — which reads as ten broken tests
  // rather than as one broken helper.
  if (res.status !== 201) assert.fail(`mint failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as Minted;
}

test("a published link serves its frozen export — the control for everything below", async () => {
  await withServer("happy", async ({ base }) => {
    const { token } = await mintLink(base);
    const res = await fetch(`${base}/p/${token}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body, PDF_BYTES, "the bytes served are not the bytes published");
  });
});

test("⚠ the TOKEN is returned once and NOTHING on the server holds it", async () => {
  await withServer("hash", async ({ base, dir }) => {
    const { token } = await mintLink(base);
    // The listing must never carry it back.
    const listed = await (
      await fetch(`${base}/admin/links`, { headers: { authorization: `Bearer ${ADMIN}` } })
    ).json();
    assert.equal(JSON.stringify(listed).includes(token), false, "the token came back in the listing");

    // ⚠ And the database itself must not hold it. Read the server's own file — the
    // listing could be filtering a token the row still carries, and a stored bearer
    // credential is the difference between a leaked table and a leaked workspace.
    // ⚠ **The `-wal` file too, and the control assertion below is what found this.**
    // The store runs in WAL mode, so a just-written row lives in `rooms.db-wal`
    // until a checkpoint — reading `rooms.db` alone finds neither the token nor its
    // hash and passes the "no token on disk" half for entirely the wrong reason.
    const raw = Buffer.concat(
      ["rooms.db", "rooms.db-wal", "rooms.db-shm"].map((f) => {
        try {
          return readFileSync(join(dir, f));
        } catch {
          return Buffer.alloc(0);
        }
      }),
    );
    assert.equal(raw.includes(Buffer.from(token, "utf8")), false, "the raw token is on disk");
    // The control: the HASH of it IS there, so the search above is looking at the
    // bytes the server actually wrote.
    assert.equal(
      raw.includes(Buffer.from(createHash("sha256").update(token, "utf8").digest("hex"), "utf8")),
      true,
      "neither the token nor its hash is in these files — the probe is looking at the wrong thing",
    );
  });
});

test("⚠⚠ a password-protected link does NOT hand over the bytes to a plain GET", async () => {
  // The probe an attacker makes is the one that skips the form entirely.
  await withServer("pw-get", async ({ base }) => {
    const { token } = await mintLink(base, { password: "hunter2" });
    const res = await fetch(`${base}/p/${token}`);
    assert.equal(res.status, 401);
    assert.notEqual(res.headers.get("content-type"), "application/pdf");
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.includes(Buffer.from("%PDF")), false, "the artifact leaked to an unauthenticated GET");
  });
});

test("a password link opens on the right password and refuses the wrong one", async () => {
  await withServer("pw-post", async ({ base }) => {
    const { token } = await mintLink(base, { password: "hunter2" });
    const wrong = await fetch(`${base}/p/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "nope" }).toString(),
    });
    assert.equal(wrong.status, 401);
    assert.equal(Buffer.from(await wrong.arrayBuffer()).includes(Buffer.from("%PDF")), false);

    const right = await fetch(`${base}/p/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "hunter2" }).toString(),
    });
    assert.equal(right.status, 200);
    assert.deepEqual(Buffer.from(await right.arrayBuffer()), PDF_BYTES);
  });
});

test("⚠⚠ a REVOKED link is dead even with the RIGHT password, and its bytes are gone", async () => {
  await withServer("revoke", async ({ base, dir }) => {
    const { token, id } = await mintLink(base, { password: "hunter2" });
    const revoked = await fetch(`${base}/admin/links/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    assert.equal(revoked.status, 200);

    // ⚠ The RIGHT password, on purpose: a revoked link that still checks the
    // password would pass a test that supplied a wrong one, whichever order the
    // checks ran in. This is the probe that can tell the two apart.
    const res = await fetch(`${base}/p/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "hunter2" }).toString(),
    });
    assert.equal(res.status, 404, "a revoked link answered something other than 'not here'");
    assert.equal(Buffer.from(await res.arrayBuffer()).includes(Buffer.from("%PDF")), false);

    // §14.3 lists it still — revocation is a stamp — and the row shows it dead.
    const listing = (await (
      await fetch(`${base}/admin/links`, { headers: { authorization: `Bearer ${ADMIN}` } })
    ).json()) as { links: { id: string; revokedAt: number | null }[] };
    const row = listing.links.find((l) => l.id === id);
    assert.ok(row, "the revoked link vanished from the listing");
    assert.ok(row!.revokedAt, "the listing does not show it as revoked");

    // ⚠ **And the BYTES are actually gone**, which this test's name claims and
    // nothing above it checked: every assertion so far is satisfied by the verdict
    // alone, so the artifact could still be sitting in the store. A withdrawn
    // programme left in a store whose purpose is anonymous reach is the thing
    // dropping it exists to prevent.
    const store = new SqliteStore(join(dir, "rooms.db"));
    const leftBehind = await store.getArtifact(id);
    await store.close();
    assert.equal(leftBehind, null, "a revoked link's export is still in the store");
  });
});

test("⚠ §2.7's rate limit answers a GUESSER, whose tokens are all unknown", async () => {
  // ⚠ Counted on the token HASH rather than the resolved link, so an unknown token
  // has something to count against. Counting the link would leave guessing — the
  // one thing the limit exists for — completely unmetered.
  await withServer("ratelimit", async ({ base }) => {
    const guess = `${"q".repeat(43)}`;
    let sawLimit = false;
    for (let i = 0; i < 200; i++) {
      const res = await fetch(`${base}/p/${guess}`);
      if (res.status === 429) {
        sawLimit = true;
        break;
      }
      assert.equal(res.status, 404, `an unknown token answered ${res.status}`);
    }
    assert.equal(sawLimit, true, "200 guesses at one token were all served — nothing is rate-limited");
  });
});

test("⚠ an EXPIRED link is refused, and an unknown one gets the same answer", async () => {
  await withServer("expiry", async ({ base }) => {
    const { token } = await mintLink(base, { expiresAt: Date.now() - 1000 });
    const expired = await fetch(`${base}/p/${token}`);
    const unknown = await fetch(`${base}/p/${"z".repeat(43)}`);
    assert.equal(expired.status, 404);
    assert.equal(unknown.status, 404);
    // ⚠ Byte-identical: any difference at all is a way to ask whether a link ever
    // existed, which is the oracle `refusalMessage` and `refusalStatus` refuse to be.
    assert.equal(await expired.text(), await unknown.text());
  });
});

test("⚠ the served response denies the artifact an origin, and withholds the referrer", async () => {
  await withServer("headers", async ({ base }) => {
    const { token } = await mintLink(base);
    const res = await fetch(`${base}/p/${token}`);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy") ?? "", /sandbox/);
    // ⚠ The token is IN this URL — a navigation out would put it in an access log.
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="Tower programme\.pdf"$/);
  });
});

test("⚠ an SVG artifact is refused AT MINT — it never reaches the store", async () => {
  await withServer("svg", async ({ base }) => {
    const res = await fetch(`${base}/admin/links`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({
        targetId: "sht_1",
        createdBy: "ann@example.test",
        contentType: "image/svg+xml",
        bytesBase64: Buffer.from("<svg onload=\"fetch('/admin/state')\"></svg>").toString("base64"),
      }),
    });
    assert.equal(res.status, 400, "an SVG was accepted for serving from this origin");
  });
});

test("⚠ minting requires the admin token; an anonymous caller cannot publish", async () => {
  await withServer("mint-auth", async ({ base }) => {
    const res = await fetch(`${base}/admin/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        targetId: "sht_1",
        createdBy: "mallory",
        contentType: "application/pdf",
        bytesBase64: PDF_BYTES.toString("base64"),
      }),
    });
    assert.equal(res.status, 401);
    // And the listing is gated too — the counts say who has been reading.
    assert.equal((await fetch(`${base}/admin/links`)).status, 401);
  });
});

test("§14.3 — an access COUNT rises on a serve and not on a refusal", async () => {
  await withServer("counts", async ({ base }) => {
    const { token, id } = await mintLink(base, { password: "hunter2" });
    await fetch(`${base}/p/${token}`); // refused: no password
    await fetch(`${base}/p/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "wrong" }).toString(),
    }); // refused: wrong password
    const ok = await fetch(`${base}/p/${token}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: "hunter2" }).toString(),
    });
    assert.equal(ok.status, 200);

    const listing = (await (
      await fetch(`${base}/admin/links`, { headers: { authorization: `Bearer ${ADMIN}` } })
    ).json()) as { links: { id: string; accessCount: number }[] };
    // ⚠ One, not three. An admin reads this number to decide whether a link is
    // still wanted; counting refusals would make somebody GUESSING at a link look
    // exactly like somebody reading it.
    assert.equal(listing.links.find((l) => l.id === id)?.accessCount, 1);
  });
});

test("⚠ a published link survives a RESTART — otherwise it is not published", async () => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/amed-plink-restart-${process.pid}`;
  rmSync(dir, { recursive: true, force: true });
  let token = "";
  const first = await startSelfHostedServer({ ...baseConfig, dataDir: dir });
  try {
    token = (await mintLink(`http://127.0.0.1:${first.port}`)).token;
  } finally {
    await first.close();
  }
  const second = await startSelfHostedServer({ ...baseConfig, dataDir: dir });
  try {
    const res = await fetch(`http://127.0.0.1:${second.port}/p/${token}`);
    assert.equal(res.status, 200, "the link did not survive the restart");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PDF_BYTES);
  } finally {
    await second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("⚠ a link whose artifact is GONE reads as the same dead link", async () => {
  // Reachable if a mint half-failed, or if the bytes were dropped under it. It must
  // not be distinguishable from an unknown link, or the difference says it was real.
  await withServer("orphan", async ({ base, dir }) => {
    const { token, id } = await mintLink(base);
    assert.equal((await fetch(`${base}/p/${token}`)).status, 200, "control: it serves while the artifact is there");

    // Reach past the server into its own store, exactly as the permission e2e does.
    const store = new SqliteStore(join(dir, "rooms.db"));
    await store.deleteArtifact(id);
    await store.close();

    const orphaned = await fetch(`${base}/p/${token}`);
    const unknown = await fetch(`${base}/p/${"z".repeat(43)}`);
    assert.equal(orphaned.status, 404);
    assert.equal(await orphaned.text(), await unknown.text(), "an artifact-less link is distinguishable from an unknown one");
  });
});

test("⚠⚠ the admin API answers a browser PREFLIGHT — found by driving, not by testing", async () => {
  // ⚠ **This is the defect the seam produced.** Manage's web shell is a first-class
  // surface, so publishing is a cross-origin POST carrying `Authorization`, which a
  // browser preflights. An unanswered preflight is `Failed to fetch` — no status,
  // nothing in any log — and NEITHER repo's suite could see it: these tests call
  // `fetch` from Node, where there is no origin and no preflight, and Manage's
  // inject a fake fetcher.
  await withServer("cors", async ({ base }) => {
    const pre = await fetch(`${base}/admin/links`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:1422",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(pre.status, 204, "the preflight was not answered");
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
    assert.match(pre.headers.get("access-control-allow-headers") ?? "", /authorization/i);
    // ⚠ Never credentials: with them, `*` is illegal and an echoed origin would let
    // any site the admin has open make authenticated requests on their behalf.
    assert.equal(pre.headers.get("access-control-allow-credentials"), null);
    // The real request carries the header too, or the browser discards the response.
    const { id } = await mintLink(base);
    assert.ok(id);
  });
});

test("⚠⚠ a PUBLISHED link gets NO cross-origin permission — a reader navigates", async () => {
  // Navigation needs no CORS at all, and granting it would let any page in the
  // world fetch a published artifact's bytes cross-origin and read them — turning a
  // link somebody was sent into one every site they visit can harvest.
  await withServer("cors-p", async ({ base }) => {
    const { token } = await mintLink(base);
    const res = await fetch(`${base}/p/${token}`, { headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), null, "a published link is readable cross-origin");
  });
});
