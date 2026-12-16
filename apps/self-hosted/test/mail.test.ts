/**
 * Huddle email — `docs/HUDDLE.md` §A9, §A3.3, §A11 step 9.
 *
 * The step's gate, from the spec: **against a local fake SMTP listener; an unverified
 * open-mode address is never mailed.** No real network, no real mail: every send here
 * goes to a `node:net` server on 127.0.0.1 that speaks just enough SMTP to accept a
 * message and record it (or, for the credential tests, to offer AUTH and record whether
 * anybody tried it).
 *
 * ⚠ Every listener is closed in a `finally`, and its sockets destroyed, so a failing
 * assertion cannot leave `node --test` waiting on an open server.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import {
  buildFinished,
  buildInvite,
  buildPurgeWarning,
  buildReopened,
  buildVerificationCode,
  checkVerificationCode,
  createMailer,
  formatMailDate,
  mailStatusLine,
  mayMail,
  mayResendVerification,
  newVerificationCode,
  parseMailSettings,
  scrub,
  OFF_ERROR,
  VERIFICATION_CODE_TTL_MS,
  type BuiltMail,
  type MailAudience,
  type MailConfig,
  type MailPermit,
  type MailTransport,
} from "../src/mail.ts";
import { loadConfig } from "../src/config.ts";

/* ── the fake SMTP listener ────────────────────────────────────────────────── */

interface Received {
  mailFrom: string;
  rcptTo: string[];
  data: string;
}
interface FakeSmtp {
  port: number;
  connections: number;
  messages: Received[];
  /** Every AUTH command line a client sent. ⚠ Over this plaintext listener it must stay EMPTY. */
  authAttempts: string[];
  close(): Promise<void>;
}

/**
 * Enough SMTP for nodemailer: greeting, EHLO, (AUTH), MAIL, RCPT, DATA, QUIT.
 * ⚠ It never offers STARTTLS — so it stands in for a relay, or a man in the middle,
 * that would take a password in clear if a client offered one.
 */
async function startFakeSmtp(opts: { offerAuth?: boolean } = {}): Promise<FakeSmtp> {
  const sockets = new Set<Socket>();
  const fake: FakeSmtp = {
    port: 0,
    connections: 0,
    messages: [],
    authAttempts: [],
    close: async () => {},
  };
  const server = createServer((sock) => {
    fake.connections++;
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    let buf = "";
    let inData = false;
    let cur: Received = { mailFrom: "", rcptTo: [], data: "" };
    const say = (s: string) => sock.write(s + "\r\n");
    say("220 fake.test ESMTP");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            fake.messages.push(cur);
            cur = { mailFrom: "", rcptTo: [], data: "" };
            say("250 2.0.0 queued");
          } else cur.data += (line.startsWith("..") ? line.slice(1) : line) + "\r\n";
          continue;
        }
        const verb = line.split(" ")[0]!.toUpperCase();
        if (verb === "EHLO") say(opts.offerAuth ? "250-fake.test\r\n250 AUTH PLAIN LOGIN" : "250 fake.test");
        else if (verb === "HELO") say("250 fake.test");
        else if (verb === "AUTH") {
          fake.authAttempts.push(line);
          say("235 2.7.0 accepted");
        } else if (verb === "MAIL") {
          cur.mailFrom = line;
          say("250 ok");
        } else if (verb === "RCPT") {
          cur.rcptTo.push(line);
          say("250 ok");
        } else if (verb === "DATA") {
          inData = true;
          say("354 go ahead");
        } else if (verb === "RSET" || verb === "NOOP") say("250 ok");
        else if (verb === "QUIT") {
          say("221 bye");
          sock.end();
        } else say("502 not implemented");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fake.port = (server.address() as { port: number }).port;
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  return fake;
}

async function withFake(fn: (f: FakeSmtp) => Promise<void>, opts: { offerAuth?: boolean } = {}): Promise<void> {
  const fake = await startFakeSmtp(opts);
  try {
    await fn(fake);
  } finally {
    await fake.close();
  }
}

/** A port nothing listens on: bind one, remember it, close it. */
async function deadPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** The headers of a received message, unfolded, by lower-cased name. */
function headersOf(data: string): Map<string, string[]> {
  const head = data.split("\r\n\r\n")[0]!.replace(/\r\n[ \t]+/g, " ");
  const out = new Map<string, string[]>();
  for (const line of head.split("\r\n")) {
    const c = line.indexOf(":");
    if (c < 1) continue;
    const k = line.slice(0, c).toLowerCase();
    out.set(k, [...(out.get(k) ?? []), line.slice(c + 1).trim()]);
  }
  return out;
}

function on(settings: { smtpUrl: string; mailFrom?: string; publicUrl?: string }): MailConfig {
  const r = parseMailSettings({ mailFrom: '"Amalgative Huddle" <huddle@firm.example>', publicUrl: "https://review.firm.example:8788", ...settings });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("; "));
  return r.config;
}

const PUB = "https://review.firm.example:8788";
const PASSWORD = "S3cr3t:p@ss/word";
const ENCODED = encodeURIComponent(PASSWORD);

const audience: MailAudience = {
  invites: [{ email: "Invitee@Firm.Example", verifiedAt: undefined }],
  verifiedAttendees: [{ email: "proved@elsewhere.example", verifiedAt: 1_700_000_000_000 }],
  hostEmail: "host@firm.example",
};

function inviteMail(): BuiltMail {
  const b = buildInvite({ title: "Level 3 review", hostName: "Pat Host", code: "ABCD-EFGH-JKMN", hasPassword: true, publicUrl: PUB });
  assert.ok(b.ok);
  return b.mail;
}

/* ── settings ──────────────────────────────────────────────────────────────── */

test("settings: an empty AMED_SMTP_URL is OFF, not an error — and AMED_PUBLIC_URL is still read", () => {
  const r = parseMailSettings({ smtpUrl: "", mailFrom: "", publicUrl: "https://review.firm.example:8788/" });
  assert.deepEqual(r, { ok: true, config: { mode: "off", publicUrl: "https://review.firm.example:8788" } });
  const cfg = loadConfig({});
  assert.equal(cfg.smtpUrl, "");
  assert.equal(cfg.mailFrom, "");
  assert.equal(cfg.publicUrl, "");
  const env = loadConfig({ AMED_SMTP_URL: "smtp://h:25", AMED_MAIL_FROM: "a@b.example", AMED_PUBLIC_URL: PUB });
  assert.deepEqual([env.smtpUrl, env.mailFrom, env.publicUrl], ["smtp://h:25", "a@b.example", PUB]);
});

test("settings: smtps:// and smtp:// parse, with their default ports and DECODED credentials", () => {
  const a = on({ smtpUrl: `smtps://mailer%40firm.example:${ENCODED}@smtp.firm.example` });
  assert.equal(a.mode, "on");
  if (a.mode !== "on") return;
  assert.deepEqual(a.smtp, { host: "smtp.firm.example", port: 465, secure: true, auth: { user: "mailer@firm.example", pass: PASSWORD } });
  const b = on({ smtpUrl: "smtp://relay.lan" });
  if (b.mode !== "on") return assert.fail("expected on");
  assert.deepEqual(b.smtp, { host: "relay.lan", port: 587, secure: false });
});

test("⚠⚠ settings: no error ever carries the SMTP URL or its password", () => {
  const bad = [
    `smtps://user:${ENCODED}@`, // no host
    `smtps://user:${ENCODED}@host:99999`, // bad port → not a URL
    `http://user:${ENCODED}@host`, // wrong scheme
    `smtps://user:${ENCODED}@host/path?x=1`, // options
    `smtps://user:%E0%A4%A@host`, // bad percent-encoding
    `not a url ${PASSWORD}`,
  ];
  for (const smtpUrl of bad) {
    const r = parseMailSettings({ smtpUrl, mailFrom: "a@b.example" });
    assert.equal(r.ok, false, smtpUrl);
    if (r.ok) continue;
    const all = r.errors.join("\n");
    assert.match(all, /AMED_SMTP_URL/);
    for (const secret of [PASSWORD, ENCODED, smtpUrl, "E0%A4"]) assert.ok(!all.includes(secret), `error leaked ${secret}: ${all}`);
  }
});

test("settings: AMED_MAIL_FROM is required with SMTP, and must be one line holding one address", () => {
  const miss = parseMailSettings({ smtpUrl: "smtp://relay.lan" });
  assert.ok(!miss.ok && miss.errors.some((e) => e.includes("AMED_MAIL_FROM is required")));
  for (const from of ["huddle@firm.example\r\nBcc: victim@x.example", '"Huddle\r\nBcc: victim@x.example" <huddle@firm.example>', "not an address", '"A" <a@x.example>, b@y.example']) {
    const r = parseMailSettings({ smtpUrl: "smtp://relay.lan", mailFrom: from });
    assert.ok(!r.ok && r.errors.some((e) => e.includes("AMED_MAIL_FROM is not an address")), from);
  }
  for (const from of ["huddle@firm.example", '"Amalgative Huddle" <huddle@firm.example>', "Huddle <huddle@firm.example>"]) {
    assert.ok(parseMailSettings({ smtpUrl: "smtp://relay.lan", mailFrom: from }).ok, from);
  }
});

test("settings: AMED_PUBLIC_URL refuses what no recipient can use", () => {
  for (const [publicUrl, why] of [
    ["http://0.0.0.0:8788", "unspecified"],
    ["http://[::]:8788", "unspecified"],
    ["https://u:p@review.firm.example", "user name or password"],
    ["ftp://review.firm.example", "https://"],
    ["https://review.firm.example/?a=1", "query"],
    ["review.firm.example", "not a valid URL"],
  ] as const) {
    const r = parseMailSettings({ publicUrl });
    assert.ok(!r.ok && r.errors.some((e) => e.includes(why)), `${publicUrl}: ${JSON.stringify(r)}`);
  }
  const sub = parseMailSettings({ publicUrl: "https://firm.example/amalgative///" });
  assert.deepEqual(sub, { ok: true, config: { mode: "off", publicUrl: "https://firm.example/amalgative" } });
});

test("⚠ the boot-log line names the relay and never the password", () => {
  const cfg = on({ smtpUrl: `smtps://mailer:${ENCODED}@smtp.firm.example:465` });
  const line = mailStatusLine(cfg);
  assert.match(line, /email: on via smtps:\/\/smtp\.firm\.example:465 as mailer/);
  assert.ok(!line.includes(PASSWORD) && !line.includes(ENCODED), line);
  assert.match(mailStatusLine({ mode: "off", publicUrl: null }), /email: off.*mails with links are refused/);
});

/* ── a real send, and mail OFF ─────────────────────────────────────────────── */

test("⚠⚠ a real send reaches the SMTP listener with the right From, To and Subject", async () => {
  await withFake(async (fake) => {
    const mailer = createMailer(on({ smtpUrl: `smtp://127.0.0.1:${fake.port}` }));
    assert.equal(mailer.enabled, true);
    const may = mayMail("invitee@firm.example", "invite", audience);
    assert.ok(may.ok);
    const r = await mailer.send({ permit: may.permit, mail: inviteMail() });
    assert.deepEqual(r, { ok: true });
    assert.equal(fake.messages.length, 1);
    const m = fake.messages[0]!;
    assert.equal(m.mailFrom.replace(/\s.*$/, ""), "MAIL");
    assert.match(m.mailFrom, /FROM:<huddle@firm\.example>/);
    assert.deepEqual(m.rcptTo.map((l) => l.replace(/^RCPT TO:/i, "")), ["<invitee@firm.example>"]);
    const h = headersOf(m.data);
    /* nodemailer drops quotes a display name does not need. */
    assert.deepEqual(h.get("from"), ["Amalgative Huddle <huddle@firm.example>"]);
    assert.deepEqual(h.get("to"), ["invitee@firm.example"]);
    assert.deepEqual(h.get("subject"), ["Invitation: Level 3 review"]);
  });
});

test("⚠⚠ mail OFF returns NOT SENT, and contacts nothing", async () => {
  await withFake(async (fake) => {
    let transports = 0;
    const mailer = createMailer({ mode: "off", publicUrl: PUB }, {
      transport: () => {
        transports++;
        return { sendMail: async () => ({}) };
      },
    });
    assert.equal(mailer.enabled, false);
    const may = mayMail("invitee@firm.example", "invite", audience);
    assert.ok(may.ok);
    const r = await mailer.send({ permit: may.permit, mail: inviteMail() });
    assert.deepEqual(r, { ok: false, reason: "off", error: OFF_ERROR });
    assert.match(OFF_ERROR, /nothing was sent/);
    const t = await mailer.sendTest("admin@firm.example");
    assert.equal(t.ok, false);
    assert.equal(transports, 0, "an OFF mailer built a transport");
    assert.equal(fake.connections, 0);
  });
});

test("admin test email: one fixed message to one address; a list is refused", async () => {
  await withFake(async (fake) => {
    const mailer = createMailer(on({ smtpUrl: `smtp://127.0.0.1:${fake.port}` }));
    assert.deepEqual(await mailer.sendTest("Admin@Firm.Example"), { ok: true });
    assert.equal(fake.messages.length, 1);
    assert.deepEqual(headersOf(fake.messages[0]!.data).get("subject"), ["Amalgative server: test email"]);
    const list = await mailer.sendTest("admin@firm.example, victim@else.example");
    assert.equal(list.ok, false);
    assert.equal(fake.messages.length, 1);
  });
});

test("⚠ a title with a line break cannot become a second header or a second recipient", async () => {
  await withFake(async (fake) => {
    const mailer = createMailer(on({ smtpUrl: `smtp://127.0.0.1:${fake.port}` }));
    const b = buildInvite({ title: "Review\r\nBcc: victim@else.example", hostName: "Pat\nHost", code: "ABCD-EFGH-JKMN", hasPassword: false, publicUrl: PUB });
    assert.ok(b.ok);
    assert.ok(!/[\r\n]/.test(b.mail.subject), b.mail.subject);
    const may = mayMail("invitee@firm.example", "invite", audience);
    assert.ok(may.ok);
    assert.deepEqual(await mailer.send({ permit: may.permit, mail: b.mail }), { ok: true });
    const m = fake.messages[0]!;
    assert.equal(m.rcptTo.length, 1);
    const h = headersOf(m.data);
    assert.equal(h.get("bcc"), undefined);
    assert.equal(h.get("subject")!.length, 1);
  });
});

/**
 * ⚠ What holds this is NODEMAILER's header encoding, not ours — a second `oneLine` in
 * `mail.ts`'s sender survived mutation because of it, and was removed. So this test is a
 * pin on the dependency: if a nodemailer upgrade stops flattening, this goes red.
 */
test("⚠ a BuiltMail made by hand cannot inject a header either (nodemailer's guard, pinned)", async () => {
  await withFake(async (fake) => {
    const mailer = createMailer(on({ smtpUrl: `smtp://127.0.0.1:${fake.port}` }));
    const may = mayMail("invitee@firm.example", "invite", audience);
    assert.ok(may.ok);
    const handMade: BuiltMail = { kind: "invite", subject: "Hello\r\nBcc: victim@else.example", text: "body" };
    const r = await mailer.send({ permit: may.permit, mail: handMade });
    assert.deepEqual(r, { ok: true });
    const m = fake.messages[0]!;
    assert.equal(m.rcptTo.length, 1);
    const h = headersOf(m.data);
    assert.equal(h.get("bcc"), undefined);
    assert.deepEqual(h.get("subject"), ["Hello Bcc: victim@else.example"]);
  });
});

test("a recipient the relay REJECTS is reported as failed, never as sent", async () => {
  const mailer = createMailer(on({ smtpUrl: "smtp://relay.lan" }), { transport: () => ({ sendMail: async () => ({ rejected: ["admin@firm.example"] }) }) });
  const r = await mailer.sendTest("admin@firm.example");
  assert.deepEqual(r, { ok: false, reason: "failed", error: "the mail server refused the recipient" });
});

/* ── the messages ──────────────────────────────────────────────────────────── */

test("⚠⚠ an invite NEVER contains the password — even when one is handed to the builder", () => {
  /* A careless call site spreads the create request into the input. The type allows the
     extra field (it is not a literal), so this is exactly the mistake to survive. */
  const input = { title: "Level 3 review", hostName: "Pat Host", code: "ABCD-EFGH-JKMN", hasPassword: true, publicUrl: PUB, password: "correct horse battery" };
  const b = buildInvite(input);
  assert.ok(b.ok);
  const all = b.mail.subject + "\n" + b.mail.text;
  assert.ok(!all.includes("correct horse battery"), all);
  assert.match(b.mail.text, /The host will tell you the password/);
  assert.match(b.mail.text, /Server: https:\/\/review\.firm\.example:8788\n/);
  assert.match(b.mail.text, /Code: {3}ABCD-EFGH-JKMN/);
  /* ⚠ No join LINK: nothing serves `/h/`, and a code in a URL lands in every log on the way. */
  assert.ok(!b.mail.text.includes("/h/"), "the invite carries the join code inside a URL");

  const none = buildInvite({ ...input, hasPassword: false });
  assert.ok(none.ok);
  assert.ok(!/password/i.test(none.mail.text), "a Huddle with no password must not mention one");
});

test("⚠⚠ a mail with a LINK refuses to build without AMED_PUBLIC_URL — never a link to localhost", () => {
  const results = [
    buildInvite({ title: "T", hostName: "H", code: "ABCD-EFGH-JKMN", hasPassword: false, publicUrl: null }),
    buildFinished({ title: "T", round: 1, downloads: [{ name: "A.pdf", kind: "annotated", path: "/d/tok" }], purgeAt: null, publicUrl: null }),
    buildReopened({ title: "T", round: 2, code: "ABCD-EFGH-JKMN", publicUrl: null }),
  ];
  for (const r of results) {
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /AMED_PUBLIC_URL is not set/);
  }
  /* The two with no link build without it. */
  assert.ok(buildVerificationCode({ title: "T", code: "123456" }).ok);
  assert.ok(buildPurgeWarning({ title: "T", purgeAt: Date.UTC(2026, 9, 23) }).ok);
});

test("the verification code is 6 digits — leading zeros kept, anything else refused", () => {
  const { code } = newVerificationCode({ secret: "s".repeat(64), huddleId: "h-x", email: "a@b.example", now: 0 }, () => 42);
  assert.equal(code, "000042");
  for (let i = 0; i < 50; i++) assert.match(newVerificationCode({ secret: "s", huddleId: "h", email: "a@b.example", now: 0 }).code, /^\d{6}$/);
  const b = buildVerificationCode({ title: "Level 3 review", code: "000042" });
  assert.ok(b.ok);
  assert.match(b.mail.text, /\n {2}000042\n/);
  assert.match(b.mail.text, /10 minutes/);
  for (const bad of ["12345", "1234567", "12a456", " 123456"]) assert.equal(buildVerificationCode({ title: "T", code: bad }).ok, false, bad);
});

test("⚠ the finished mail states the date its links stop working, and links each download", () => {
  const purgeAt = Date.UTC(2026, 9, 23, 14, 0);
  const b = buildFinished({
    title: "Level 3 review",
    round: 2,
    downloads: [
      { name: "A-101.pdf", kind: "annotated", path: "/d/tokA" },
      { name: "A-101 (flattened).pdf", kind: "flattened", path: "/d/tokAf" },
      { name: "report.csv", kind: "report", path: "/d/tokR" },
    ],
    purgeAt,
    publicUrl: PUB,
  });
  assert.ok(b.ok);
  assert.equal(formatMailDate(purgeAt), "Friday 23 October 2026 (UTC)");
  assert.match(b.mail.text, /links stop working on Friday 23 October 2026 \(UTC\)/);
  assert.match(b.mail.text, /A-101\.pdf \(with markups\): https:\/\/review\.firm\.example:8788\/d\/tokA\n/);
  assert.match(b.mail.text, /\(flattened\): https:\/\/review\.firm\.example:8788\/d\/tokAf\n/);
  assert.match(b.mail.text, /report\.csv \(report\): https:\/\/review\.firm\.example:8788\/d\/tokR/);
  /* ⚠⚠ `/d/`: the `/p/` sheet route refuses a download token, so a `/p/` link is dead on arrival. */
  assert.ok(!b.mail.text.includes("/p/"), "the finished mail links the SHEET route");
  assert.match(b.mail.text, /\(round 2\)/);

  const kept = buildFinished({ title: "T", round: 1, downloads: [], purgeAt: null, publicUrl: PUB });
  assert.ok(kept.ok);
  assert.match(kept.mail.text, /work until the host deletes the Huddle/);
});

test("reopened and purge-warning mails say what they must", () => {
  const r = buildReopened({ title: "Level 3 review", round: 3, code: "ABCD-EFGH-JKMN", publicUrl: PUB });
  assert.ok(r.ok);
  assert.match(r.mail.subject, /round 3/);
  assert.match(r.mail.text, /Code: {3}ABCD-EFGH-JKMN/);
  assert.ok(!r.mail.text.includes("/h/"), "the reopened mail carries the join code inside a URL");
  const p = buildPurgeWarning({ title: "Level 3 review", purgeAt: Date.UTC(2026, 9, 23) });
  assert.ok(p.ok);
  assert.match(p.mail.text, /deleted on Friday 23 October 2026 \(UTC\)/);
  assert.match(p.mail.text, /keep it until you delete it/);
});

/* ── mayMail: the rule ─────────────────────────────────────────────────────── */

test("⚠⚠ mayMail REFUSES an unverified, self-declared address — for every purpose", () => {
  for (const purpose of ["invite", "verification", "finished", "reopened", "purgeWarning"] as const) {
    const r = mayMail("anyone@typed.example", purpose, audience);
    assert.equal(r.ok, false, purpose);
  }
  /* Named as an attendee, but never proved — and a SQLite NULL is not a proof. */
  const claimed: MailAudience = { invites: [], verifiedAttendees: [{ email: "claimed@typed.example", verifiedAt: null }] };
  assert.equal(mayMail("claimed@typed.example", "finished", claimed).ok, false);
  assert.equal(mayMail("claimed@typed.example", "reopened", claimed).ok, false);
});

test("⚠⚠ mayMail ALLOWS an invited address, and a proved one only where the spec says", () => {
  assert.ok(mayMail("  INVITEE@firm.example ", "invite", audience).ok, "case and space do not matter");
  assert.ok(mayMail("invitee@firm.example", "verification", audience).ok);
  assert.ok(mayMail("invitee@firm.example", "finished", audience).ok);
  assert.ok(mayMail("proved@elsewhere.example", "finished", audience).ok);
  assert.ok(mayMail("proved@elsewhere.example", "reopened", audience).ok);
  assert.equal(mayMail("proved@elsewhere.example", "invite", audience).ok, false, "only the host invites");
  assert.ok(mayMail("host@firm.example", "purgeWarning", audience).ok);
  assert.equal(mayMail("invitee@firm.example", "purgeWarning", audience).ok, false);
  assert.equal(mayMail("host@firm.example", "purgeWarning", { ...audience, hostEmail: null }).ok, false);
});

test("⚠⚠ mayMail refuses anything but ONE mailbox — a list on the invite list is still a list", () => {
  const sneaky: MailAudience = { invites: [{ email: "a@x.example, victim@else.example" }, { email: "b@x.example\r\nBcc: v@else.example" }], verifiedAttendees: [] };
  const a = mayMail("a@x.example, victim@else.example", "invite", sneaky);
  assert.deepEqual(a.ok ? "ok" : a.reason, "not-an-address");
  assert.equal(mayMail("b@x.example\r\nBcc: v@else.example", "invite", sneaky).ok, false);
  assert.equal(mayMail('"x" <a@x.example>', "invite", sneaky).ok, false);
});

test("⚠⚠ send takes only a REAL permit — a forged one, a spent one or a mismatched one is refused, contacting nothing", async () => {
  let sends = 0;
  const mailer = createMailer(on({ smtpUrl: "smtp://relay.lan" }), {
    transport: () => ({
      sendMail: async () => {
        sends++;
        return { rejected: [] };
      },
    }),
  });
  const forged = Object.freeze({ to: "anyone@typed.example", purpose: "invite" }) as unknown as MailPermit;
  const f = await mailer.send({ permit: forged, mail: inviteMail() });
  assert.deepEqual(f.ok ? "ok" : f.reason, "refused");
  assert.equal(sends, 0);

  const may = mayMail("invitee@firm.example", "invite", audience);
  assert.ok(may.ok);
  assert.deepEqual(await mailer.send({ permit: may.permit, mail: inviteMail() }), { ok: true });
  const again = await mailer.send({ permit: may.permit, mail: inviteMail() });
  assert.deepEqual(again.ok ? "ok" : again.reason, "refused", "a permit is single-use");
  assert.equal(sends, 1);

  const fin = mayMail("proved@elsewhere.example", "finished", audience);
  assert.ok(fin.ok);
  const wrongKind = await mailer.send({ permit: fin.permit, mail: inviteMail() });
  assert.deepEqual(wrongKind.ok ? "ok" : wrongKind.reason, "refused", "a finished-mail permit cannot send an invite");
  assert.equal(sends, 1);
});

/* ── the SMTP URL's password, on the wire and in errors ────────────────────── */

test("⚠⚠ with credentials, a relay offering no STARTTLS gets NO AUTH — and the error names no secret", async () => {
  await withFake(async (fake) => {
    const smtpUrl = `smtp://mailer:${ENCODED}@127.0.0.1:${fake.port}`;
    const mailer = createMailer(on({ smtpUrl }));
    const may = mayMail("invitee@firm.example", "invite", audience);
    assert.ok(may.ok);
    const r = await mailer.send({ permit: may.permit, mail: inviteMail() });
    assert.equal(r.ok, false);
    assert.deepEqual(fake.authAttempts, [], "the password crossed the wire in clear");
    assert.equal(fake.messages.length, 0);
    if (r.ok) return;
    assert.equal(r.reason, "failed");
    for (const s of [PASSWORD, ENCODED, smtpUrl]) assert.ok(!r.error.includes(s), r.error);
  }, { offerAuth: true });
});

test("⚠⚠ a relay that is not there fails cleanly, and the error names no secret", async () => {
  const smtpUrl = `smtps://mailer:${ENCODED}@127.0.0.1:${await deadPort()}`;
  const mailer = createMailer(on({ smtpUrl }));
  const r = await mailer.sendTest("admin@firm.example");
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.reason, "failed");
  for (const s of [PASSWORD, ENCODED, smtpUrl]) assert.ok(!r.error.includes(s), r.error);
});

test("⚠⚠ an error that DOES carry the password — raw, encoded, AUTH LOGIN or AUTH PLAIN — is scrubbed", async () => {
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const leaks = [PASSWORD, ENCODED, b64(PASSWORD), b64(`\u0000mailer\u0000${PASSWORD}`)];
  for (const leak of leaks) {
    const transport = (): MailTransport => ({
      sendMail: async () => {
        throw Object.assign(new Error(`535 auth failed for ${leak}`), { code: "EAUTH" });
      },
    });
    const mailer = createMailer(on({ smtpUrl: `smtp://mailer:${ENCODED}@relay.lan` }), { transport });
    const r = await mailer.sendTest("admin@firm.example");
    assert.equal(r.ok, false);
    if (r.ok) continue;
    assert.match(r.error, /^EAUTH: 535 auth failed for \[redacted\]$/);
    for (const s of leaks) assert.ok(!r.error.includes(s), `${leak} → ${r.error}`);
  }
  assert.equal(scrub("a-secret-b", ["secret", "a-secret"]), "[redacted]-b", "longest first");
});

/* ── verification codes (§A3.3) ────────────────────────────────────────────── */

const V = { secret: "k".repeat(64), huddleId: "h-abcdefghijklmnop", email: "invitee@firm.example" };

test("⚠ a verification code: right once, 5 attempts, 10 minutes, bound to its address", () => {
  const t0 = 1_000_000;
  const { code, challenge } = newVerificationCode({ ...V, now: t0 }, () => 123456);
  assert.equal(code, "123456");
  assert.equal(challenge.expiresAt - t0, VERIFICATION_CODE_TTL_MS);
  assert.equal(VERIFICATION_CODE_TTL_MS, 10 * 60_000);
  assert.equal(challenge.attemptsLeft, 5);
  assert.ok(!JSON.stringify(challenge).includes(code), "the stored challenge holds a hash, not the code");

  assert.deepEqual(checkVerificationCode(challenge, { ...V, attempt: " 123 456 ", now: t0 + 1 }), { ok: true });
  assert.equal(checkVerificationCode(challenge, { ...V, email: "other@firm.example", attempt: code, now: t0 + 1 }).ok, false, "a code for one address verifies no other");
  assert.equal(checkVerificationCode(challenge, { ...V, huddleId: "h-zzzzzzzzzzzzzzzz", attempt: code, now: t0 + 1 }).ok, false);
  const late = checkVerificationCode(challenge, { ...V, attempt: code, now: t0 + VERIFICATION_CODE_TTL_MS });
  assert.deepEqual(late, { ok: false, reason: "expired", challenge: null });

  let c = challenge;
  for (let i = 1; i <= 4; i++) {
    const r = checkVerificationCode(c, { ...V, attempt: "000000", now: t0 + i });
    assert.ok(!r.ok && r.reason === "wrong" && r.challenge);
    if (r.ok || !r.challenge) return;
    assert.equal(r.challenge.attemptsLeft, 5 - i);
    c = r.challenge;
  }
  const fifth = checkVerificationCode(c, { ...V, attempt: "000000", now: t0 + 5 });
  assert.deepEqual(fifth, { ok: false, reason: "exhausted", challenge: null });
  const spent = { ...c, attemptsLeft: 0 };
  assert.deepEqual(checkVerificationCode(spent, { ...V, attempt: code, now: t0 + 6 }), { ok: false, reason: "exhausted", challenge: null }, "the right code after five wrong ones is still refused");
});

test("⚠ verification mail cannot be used to flood an invited address", () => {
  const t = 10_000_000;
  assert.deepEqual(mayResendVerification([], t), { ok: true });
  assert.deepEqual(mayResendVerification([t - 30_000], t), { ok: false, retryAt: t + 30_000 });
  assert.deepEqual(mayResendVerification([t - 61_000], t), { ok: true });
  const five = [t - 3_000_000, t - 2_000_000, t - 1_000_000, t - 500_000, t - 100_000];
  assert.deepEqual(mayResendVerification(five, t), { ok: false, retryAt: t - 3_000_000 + 3_600_000 });
  assert.deepEqual(mayResendVerification([t - 4_000_000, ...five.slice(1)], t), { ok: true }, "an hour-old send no longer counts");
});
