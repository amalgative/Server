/**
 * Huddle mail, WIRED — `docs/HUDDLE.md` §A3.3, §A8, §A9.2. `mail.test.ts` proves the
 * module; this proves the service sends what it should, to whom it may, and nothing else.
 *
 * The mailer is the REAL one (so its permit check is real) over a fake transport that
 * records every message — no network, no SMTP.
 *
 * ⚠⚠ The properties that matter most, each asserted as "no mail was sent":
 * - nobody without the join code (and password) can make the server send mail;
 * - an open-mode walk-in is never mailed — not even a code (owner, 2026-09-23);
 * - a finished mail carries only ITS recipient's links.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStore, type PublishedLinkStore } from "@amalgative/storage";
import type { PublishedLink } from "@amalgative/protocol";
import { createHuddleService } from "../src/huddles.ts";
import { createMailer, parseMailSettings, type Mailer } from "../src/mail.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const PUB = "https://review.firm.example:8788";

type Sent = { to: string; subject: string; text: string };

/** The four link-store methods the service uses, in memory (MemoryStore has none). */
function linkStore(): PublishedLinkStore {
  const links = new Map<string, PublishedLink>();
  return {
    findByTokenHash: async (h) => [...links.values()].find((l) => l.tokenHash === h) ?? null,
    listLinks: async (ws) => [...links.values()].filter((l) => l.workspaceId === ws),
    saveLink: async (l) => void links.set(l.id, l),
    recordAccess: async (id) => { const l = links.get(id); if (l) l.accessCount++; },
    revokeLink: async (id, at) => { const l = links.get(id); if (l) l.revokedAt = at; },
  };
}

function world(opts: { mail?: boolean; host?: string } = {}) {
  const sent: Sent[] = [];
  let mailer: Mailer | undefined;
  if (opts.mail !== false) {
    const cfg = parseMailSettings({ smtpUrl: "smtp://relay.firm.example:25", mailFrom: "huddle@firm.example", publicUrl: PUB });
    assert.ok(cfg.ok);
    mailer = createMailer(cfg.config, { transport: () => ({ sendMail: async (m) => { sent.push({ to: m.to, subject: m.subject, text: m.text }); return {}; } }) });
  }
  let clock = T0;
  const store = new MemoryStore();
  const svc = createHuddleService({
    store, secret: "s".repeat(64), hostCode: "", now: () => clock, mailer, publicUrl: PUB,
    links: { store: linkStore(), workspaceId: "wsp" },
    rooms: { liveSnapshot: () => null, discardWhere: () => [], kick: () => false },
  });
  const make = async (over: Record<string, unknown> = {}) => {
    const r = await svc.create({ title: "Level 3", identity: opts.host ?? "ann@firm.example", mode: "invite", ...over }, { admin: true });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const h = r.body as { huddleId: string; code: string; hostKey: string };
    const password = typeof over.password === "string" ? over.password : undefined;
    /** A fresh host ticket — they live ten minutes, and some tests move the clock by days. */
    const hostTicket = async () => ((await svc.join({ code: h.code, identity: opts.host ?? "ann@firm.example", hostKey: h.hostKey, ...(password ? { password } : {}) })).body as { ticket: string }).ticket;
    const host = await hostTicket();
    return { ...h, host, auth: `Bearer ${host}`, fresh: async () => `Bearer ${await hostTicket()}` };
  };
  return { svc, store, sent, make, tick: (ms: number) => { clock += ms; }, now: () => clock };
}

const codeIn = (s: Sent) => /\n {2}(\d{6})\n/.exec(s.text)?.[1];

test("⚠⚠⚠ VERIFICATION: required → a code by mail → a device token that works later — and a code works ONCE", async () => {
  const w = world();
  const h = await w.make({ requireVerification: true });
  await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "manage" } });
  assert.equal(((await w.svc.listInvites({ huddleId: h.huddleId, authorization: h.auth })).body as { requireVerification: boolean }).requireVerification, true,
    "the invite list does not say verification is required — the host's switch would show it off");

  assert.deepEqual((await w.svc.join({ code: h.code, identity: "bo@firm.example" })).body, { reason: "verification-required" },
    "⚠⚠⚠ an invitee got their role in a Huddle that requires proof, by typing an address");

  const ask = await w.svc.join({ code: h.code, identity: "bo@firm.example", sendVerificationCode: true });
  assert.equal(ask.status, 202);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.to, "bo@firm.example");
  const code = codeIn(w.sent[0]!)!;
  assert.match(code, /^\d{6}$/);
  assert.ok(!JSON.stringify(ask.body).includes(code), "⚠⚠⚠ the code came back in the HTTP reply — anyone who typed the address could read it");

  const again = await w.svc.join({ code: h.code, identity: "bo@firm.example", sendVerificationCode: true });
  assert.equal(again.status, 429, "a second code within a minute");
  assert.equal(w.sent.length, 1);

  const wrong = code === "000000" ? "111111" : "000000";
  assert.deepEqual((await w.svc.join({ code: h.code, identity: "bo@firm.example", verificationCode: wrong })).body, { reason: "verification-failed" });
  const ok = await w.svc.join({ code: h.code, identity: "bo@firm.example", verificationCode: code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const body = ok.body as { verified: boolean; deviceToken?: string; role: string };
  assert.equal(body.verified, true);
  assert.equal(body.role, "manage");
  assert.ok(body.deviceToken && body.deviceToken.length >= 40);
  assert.ok((await w.store.listHuddleInvites(h.huddleId)).find((i) => i.email === "bo@firm.example")?.verifiedAt, "the invite does not record the proof");

  assert.deepEqual((await w.svc.join({ code: h.code, identity: "bo@firm.example", verificationCode: code })).body, { reason: "verification-failed" },
    "⚠⚠ a verification code worked TWICE");
  const later = await w.svc.join({ code: h.code, identity: "bo@firm.example", verification: body.deviceToken });
  assert.equal((later.body as { verified: boolean }).verified, true, "the device token did not verify a later join");
  assert.deepEqual((await w.svc.join({ code: h.code, identity: "cy@firm.example", verification: body.deviceToken })).body, { reason: "not-invited" });
});

test("⚠⚠⚠ nobody without the join code — or the password — can make the server send mail", async () => {
  const w = world();
  const h = await w.make({ password: "hunter2" });
  await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup" } });
  assert.equal((await w.svc.join({ code: "WRONG-CODE-0000", identity: "bo@firm.example", sendVerificationCode: true })).status, 401);
  assert.equal((await w.svc.join({ code: h.code, identity: "bo@firm.example", sendVerificationCode: true })).status, 401, "no password");
  assert.equal((await w.svc.join({ code: h.code, password: "nope", identity: "bo@firm.example", sendVerificationCode: true })).status, 401);
  assert.deepEqual(w.sent, [], "⚠⚠⚠ mail went out to a caller who never proved the code and password");
  assert.equal((await w.svc.join({ code: h.code, password: "hunter2", identity: "bo@firm.example", sendVerificationCode: true })).status, 202);
  assert.equal(w.sent.length, 1);
});

test("⚠⚠ an open-mode WALK-IN is never mailed — not even a code (owner, 2026-09-23)", async () => {
  const w = world();
  const h = await w.make({ mode: "open" });
  const r = await w.svc.join({ code: h.code, identity: "anyone@else.example", sendVerificationCode: true });
  assert.deepEqual(r.body, { reason: "not-invited" });
  assert.deepEqual(w.sent, [], "⚠⚠⚠ the server mailed an address a walk-in TYPED");
});

test("⚠⚠ a device token dies when its address is taken off the list, and never crosses Huddles", async () => {
  const w = world();
  const a = await w.make();
  const b = await w.make();
  for (const h of [a, b]) await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup" } });
  await w.svc.join({ code: a.code, identity: "bo@firm.example", sendVerificationCode: true });
  const token = ((await w.svc.join({ code: a.code, identity: "bo@firm.example", verificationCode: codeIn(w.sent[0]!)! })).body as { deviceToken: string }).deviceToken;

  assert.deepEqual((await w.svc.join({ code: b.code, identity: "bo@firm.example", verification: token })).body, { reason: "verification-failed" },
    "⚠⚠ a device token from one Huddle verified a join to ANOTHER");

  await w.svc.removeInvite({ huddleId: a.huddleId, authorization: a.auth, body: { email: "bo@firm.example" } });
  await w.svc.putInvite({ huddleId: a.huddleId, authorization: a.auth, body: { email: "bo@firm.example", role: "markup" } });
  assert.deepEqual((await w.svc.join({ code: a.code, identity: "bo@firm.example", verification: token })).body, { reason: "verification-failed" },
    "⚠⚠ a removed address's device token still verified it after re-invitation");
});

test("verification cannot be required where no mail can deliver a code", async () => {
  const w = world({ mail: false });
  assert.equal((await w.svc.create({ title: "T", identity: "ann@firm.example", requireVerification: true }, { admin: true })).status, 400);
  const h = await w.make();
  assert.equal((await w.svc.setVerification({ huddleId: h.huddleId, authorization: h.auth, body: { required: true } })).status, 400);
  await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup" } });
  assert.deepEqual((await w.svc.join({ code: h.code, identity: "bo@firm.example", sendVerificationCode: true })).body, { reason: "verification-unavailable" });
});

test("⚠ the INVITE mail: sent with a checked code, never the password — and a wrong code changes nothing", async () => {
  const w = world();
  const h = await w.make({ password: "hunter2" });
  const bad = await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup", code: "AAAA-BBBB-CCCC" } });
  assert.equal(bad.status, 400);
  assert.deepEqual(await w.store.listHuddleInvites(h.huddleId), [], "⚠ a refused invite still put the address on the list");
  assert.equal(w.sent.length, 0, "a refused invite sent mail");

  const r = await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup", code: h.code } });
  assert.equal(r.status, 201);
  assert.deepEqual((r.body as { mail: unknown }).mail, { to: "bo@firm.example", sent: true });
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, new RegExp(`Code: {3}${h.code}`));
  assert.ok(!w.sent[0]!.text.includes("hunter2"), "⚠⚠⚠ the invite mail carried the password");

  const quiet = await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "cy@firm.example", role: "view" } });
  assert.equal((quiet.body as { mail: { sent: boolean } }).mail.sent, false, "no code supplied, yet a mail was reported sent");
  assert.equal(w.sent.length, 1);
});

test("⚠⚠⚠ the FINISHED mail: each recipient gets only THEIR links; an uninvited label gets copyable text, not mail", async () => {
  const w = world();
  const h = await w.make();
  await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "bo@firm.example", role: "markup" } });
  await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: "cy@firm.example", role: "markup" } });
  await w.svc.finish({ huddleId: h.huddleId, authorization: h.auth });
  const csv = Buffer.from("id\n");
  const { createHash } = await import("node:crypto");
  await w.svc.putArtifact({ huddleId: h.huddleId, round: 1, name: "report.csv", bytes: csv, sha256: "", authorization: h.auth });
  await w.svc.complete({ huddleId: h.huddleId, authorization: h.auth, manifest: { artifacts: [{ name: "report.csv", kind: "report", sha256: createHash("sha256").update(csv).digest("hex"), bytes: csv.length }] } });

  const before = w.sent.length;
  const r = await w.svc.mintLinks({ huddleId: h.huddleId, authorization: h.auth, body: { recipients: ["bo@firm.example", "cy@firm.example", "stranger@else.example"], send: true } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const body = r.body as { links: { recipient: string; path: string }[]; mail: { to: string; sent: boolean; text?: string }[] };
  const mails = w.sent.slice(before);
  assert.deepEqual(mails.map((m) => m.to).sort(), ["bo@firm.example", "cy@firm.example"], "⚠⚠⚠ the finished mail went to an address nobody invited");

  for (const who of ["bo@firm.example", "cy@firm.example"]) {
    const mine = body.links.filter((l) => l.recipient === who).map((l) => l.path);
    const theirs = body.links.filter((l) => l.recipient !== who).map((l) => l.path);
    const text = mails.find((m) => m.to === who)!.text;
    for (const p of mine) assert.ok(text.includes(`${PUB}${p}`), `${who}'s mail is missing their own link`);
    for (const p of theirs) assert.ok(!text.includes(p), `⚠⚠⚠ ${who}'s mail carries SOMEONE ELSE's link`);
    assert.ok(!text.includes("/p/"), "the mail links the sheet route, where download tokens are refused");
  }
  const stranger = body.mail.find((m) => m.to === "stranger@else.example")!;
  assert.ok(!stranger.sent, "a mail to an uninvited address was reported sent");
  assert.ok(stranger.text?.includes("/d/"), "the uninvited recipient's links did not come back as copyable text");
});

test("⚠⚠ the PURGE WARNING goes to the host once per date, three days out — and again if the date moves", async () => {
  const w = world();
  const h = await w.make({ retentionDays: 5 });
  await w.svc.finish({ huddleId: h.huddleId, authorization: h.auth });
  await w.svc.complete({ huddleId: h.huddleId, authorization: h.auth, manifest: { artifacts: [] } });
  assert.equal(await w.svc.warnPurges(), 0, "warned five days out");
  w.tick(2 * DAY + 1);
  assert.equal(await w.svc.warnPurges(), 1);
  assert.equal(w.sent.at(-1)!.to, "ann@firm.example");
  assert.match(w.sent.at(-1)!.subject, /^Deleted on /);
  assert.equal(await w.svc.warnPurges(), 0, "⚠⚠ the host was warned AGAIN about the same date — hourly for three days");

  const moved = await w.svc.setRetention({ huddleId: h.huddleId, authorization: await h.fresh(), body: { days: 4 } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(await w.svc.warnPurges(), 1, "a moved date was not warned about");
  assert.equal(w.sent.length, 2);
});

test("no purge warning to a host who gave a NAME, not an address", async () => {
  const w = world({ host: "Pat Host" });
  const h = await w.make({ retentionDays: 1 });
  await w.svc.finish({ huddleId: h.huddleId, authorization: h.auth });
  await w.svc.complete({ huddleId: h.huddleId, authorization: h.auth, manifest: { artifacts: [] } });
  assert.equal(await w.svc.warnPurges(), 0);
  assert.deepEqual(w.sent, []);
});

test("the REOPENED mail goes to every invitee, and needs the checked join code", async () => {
  const w = world();
  const h = await w.make();
  for (const e of ["bo@firm.example", "cy@firm.example"]) await w.svc.putInvite({ huddleId: h.huddleId, authorization: h.auth, body: { email: e, role: "markup" } });
  await w.svc.finish({ huddleId: h.huddleId, authorization: h.auth });
  await w.svc.complete({ huddleId: h.huddleId, authorization: h.auth, manifest: { artifacts: [] } });
  assert.equal((await w.svc.reopen({ huddleId: h.huddleId, authorization: h.auth, body: { send: true } })).status, 400, "reopened with mail but no code");
  assert.equal((await w.svc.reopen({ huddleId: h.huddleId, authorization: h.auth, body: { send: true, code: "AAAA-BBBB-CCCC" } })).status, 400);
  const r = await w.svc.reopen({ huddleId: h.huddleId, authorization: h.auth, body: { send: true, code: h.code } });
  assert.equal(r.status, 200);
  assert.deepEqual(w.sent.map((s) => s.to).sort(), ["bo@firm.example", "cy@firm.example"]);
  assert.match(w.sent[0]!.subject, /round 2/);
});
