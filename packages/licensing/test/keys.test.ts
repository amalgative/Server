import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  mint,
  verify,
  devKeyPair,
  verifyServerLicense,
  isActive,
  checkRoomCode,
  SeatMeter,
  metersASeat,
  issueTicket,
  verifyTicket,
  billing,
  entitledToVersion,
  UPDATE_WINDOW_MS,
  storageLimitBytes,
  quotaStatus,
  canStore,
  PLANS,
} from "@amalgative/licensing";

test("mint → verify round-trips an entitlement", () => {
  const { publicKey, privateKey } = devKeyPair();
  const key = mint(
    { tier: "license", seats: 1, subject: "me@x.com", exp: null, iss: "amalgative" },
    privateKey,
  );
  const res = verify(key, publicKey);
  assert.equal(res.ok, true);
  assert.equal(res.entitlement?.tier, "license");
  assert.equal(res.entitlement?.subject, "me@x.com");
  assert.equal(res.entitlement?.exp, null);
});

test("a tampered payload fails verification", () => {
  const { publicKey, privateKey } = devKeyPair();
  const key = mint({ tier: "license", seats: 1, subject: "a", exp: null, iss: "amalgative" }, privateKey);
  const parts = key.split(".");
  // flip the tier to hosted-seat in the payload without re-signing
  const forged = Buffer.from(JSON.stringify({ t: "hosted-seat", s: 99, sub: "a", exp: null, iat: 1, iss: "x" })).toString("base64url");
  const bad = `${parts[0]}.${forged}.${parts[2]}`;
  assert.equal(verify(bad, publicKey).ok, false);
});

test("a key from a different signer is rejected", () => {
  const a = devKeyPair();
  const key = mint({ tier: "license", seats: 1, subject: "a", exp: null, iss: "amalgative" }, a.privateKey);
  // verify with a fresh, unrelated public key
  const other = generateKeyPairSync("ed25519");
  assert.equal(verify(key, other.publicKey).ok, false);
});

test("verifyServerLicense: trial is refused, license is accepted, expiry enforced", () => {
  const { publicKey, privateKey } = devKeyPair();
  const trial = mint({ tier: "trial", seats: 1, subject: "a", exp: null, iss: "amalgative" }, privateKey);
  assert.equal(verifyServerLicense(trial, publicKey).ok, false, "trial cannot host");

  const lic = mint({ tier: "license", seats: 1, subject: "a", exp: null, iss: "amalgative" }, privateKey);
  assert.equal(verifyServerLicense(lic, publicKey).ok, true);

  const expired = mint({ tier: "hosted-seat", seats: 5, subject: "a", exp: 1000, iss: "amalgative" }, privateKey);
  assert.equal(verifyServerLicense(expired, publicKey, 2000).ok, false, "expired seat refused");
  assert.equal(verifyServerLicense(expired, publicKey, 500).ok, true, "valid before expiry");

  assert.equal(verifyServerLicense(undefined, publicKey).ok, false, "missing key refused");
});

test("isActive matches tier + expiry", () => {
  assert.equal(isActive({ tier: "trial", seats: 1, subject: "a", exp: null, iat: 0, iss: "x" }), false);
  assert.equal(isActive({ tier: "license", seats: 1, subject: "a", exp: null, iat: 0, iss: "x" }), true);
});

test("checkRoomCode is exact + constant-time-safe", () => {
  assert.equal(checkRoomCode("abc123", "abc123"), true);
  assert.equal(checkRoomCode("abc123", "abc124"), false);
  assert.equal(checkRoomCode("short", "longer-code"), false);
});

test("SeatMeter enforces the paid seat cap", () => {
  const meter = new SeatMeter(() => 2); // 2 paid seats
  assert.equal(meter.acquire("t1", "u1"), true);
  assert.equal(meter.acquire("t1", "u2"), true);
  assert.equal(meter.acquire("t1", "u3"), false, "3rd seat over a 2-seat plan is blocked");
  meter.release("t1", "u1");
  assert.equal(meter.acquire("t1", "u3"), true, "a freed seat re-opens capacity");
  assert.equal(meter.inUse("t1"), 2);
});

test("a reconnect reuses the same seat", () => {
  // The old connection closed, then a new one opened. This is the sequence that
  // "idempotent" was really about.
  const meter = new SeatMeter(() => 1);
  assert.equal(meter.acquire("t1", "u1"), true);
  meter.release("t1", "u1");
  assert.equal(meter.acquire("t1", "u1"), true);
  assert.equal(meter.inUse("t1"), 1);
});

test("⚠ two devices are ONE seat, and closing one does not free it", () => {
  // ⚠ This is a bug fix, and the previous version of the test above PINNED the bug:
  // it acquired twice for one user, released once, and asserted capacity had
  // re-opened. `acquire` was idempotent while `release` deleted outright, so closing
  // a second tab freed a seat the first tab was still using — `inUse` under-reported
  // and the tenant could exceed its paid cap by one connection per person, from
  // something as ordinary as a laptop and a phone on site.
  const meter = new SeatMeter(() => 1);
  assert.equal(meter.acquire("t1", "u1"), true, "laptop");
  assert.equal(meter.acquire("t1", "u1"), true, "phone — same person, same seat");
  assert.equal(meter.inUse("t1"), 1, "one person is one seat, not two");

  meter.release("t1", "u1"); // the phone drops
  assert.equal(meter.inUse("t1"), 1, "the seat is still held by the laptop");
  assert.equal(meter.acquire("t1", "u2"), false, "…so a second person still cannot get in");

  meter.release("t1", "u1"); // the laptop closes too
  assert.equal(meter.inUse("t1"), 0);
  assert.equal(meter.acquire("t1", "u2"), true, "…and now the seat is genuinely free");
});

test("releasing a seat that was never acquired does nothing", () => {
  // The session-server registers `onClose` only on the branch that claimed a seat,
  // but a stray release must not decrement somebody else's live one either.
  const meter = new SeatMeter(() => 1);
  meter.acquire("t1", "u1");
  meter.release("t1", "u-never-here");
  meter.release("t-never-here", "u1");
  assert.equal(meter.inUse("t1"), 1);
});

// ---------------------------------------------------------------------------
// §16.4 — who costs a seat
// ---------------------------------------------------------------------------

test("⚠ §16.4 — viewers and commenters are FREE, editors and owners are metered", () => {
  // §14.3: "charging for the people who only read the thing is how these products
  // end up with three users and a monthly PDF" — and §14.2's mechanism is twenty
  // subcontractors updating a programme none of them is licensed for. A meter that
  // counted anyone who opened a dashboard would delete both features from the
  // product without anybody editing the spec.
  assert.equal(metersASeat("owner"), true);
  assert.equal(metersASeat("editor"), true);
  assert.equal(metersASeat("commenter"), false);
  assert.equal(metersASeat("viewer"), false);
});

test("⚠ a ticket with NO role is metered — absent is not free", () => {
  // A control plane that predates the claim mints tickets for connections that were
  // all metered. Reading absent as "free" would silently stop charging existing
  // tenants the moment this shipped; absent preserves today's behaviour exactly, and
  // the promise arrives when the control plane starts saying who is a viewer.
  assert.equal(metersASeat(undefined), true);
});

test("the role round-trips through a ticket", () => {
  const secret = "s3cret";
  const claims = {
    room: "project:p1",
    tenantId: "t1",
    seatKey: "u1",
    seats: 5,
    exp: Date.now() + 60_000,
    role: "viewer" as const,
  };
  const res = verifyTicket(secret, issueTicket(secret, claims));
  assert.equal(res.ok, true);
  assert.equal(res.claims?.role, "viewer");
});

test("a ticket minted without a role still verifies — old control planes keep working", () => {
  const secret = "s3cret";
  const res = verifyTicket(
    secret,
    issueTicket(secret, {
      room: "project:p1",
      tenantId: "t1",
      seatKey: "u1",
      seats: 5,
      exp: Date.now() + 60_000,
    }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.claims?.role, undefined);
  assert.equal(metersASeat(res.claims?.role), true);
});

test("named/personal/business fields round-trip through a key", () => {
  const { publicKey, privateKey } = devKeyPair();
  const key = mint(
    {
      tier: "license",
      seats: 1,
      subject: "acme-inc",
      exp: null,
      iss: "amalgative",
      holder: "Ada Lovelace",
      licenseClass: "business",
      updatesUntil: null,
    },
    privateKey,
  );
  const res = verify(key, publicKey);
  assert.equal(res.entitlement?.holder, "Ada Lovelace");
  assert.equal(res.entitlement?.licenseClass, "business");
  assert.equal(res.entitlement?.updatesUntil, null);
});

test("entitledToVersion enforces the 2-year update window on a perpetual license", () => {
  const iat = 1_000_000_000_000; // some fixed issue time
  const personal = {
    tier: "license" as const,
    seats: 1,
    subject: "a",
    exp: null,
    iat,
    iss: "amalgative",
  };
  const withinWindow = iat + UPDATE_WINDOW_MS - 1;
  const pastWindow = iat + UPDATE_WINDOW_MS + 1;
  assert.equal(entitledToVersion(personal, withinWindow), true, "build inside the window runs");
  assert.equal(entitledToVersion(personal, pastWindow), false, "newer build needs an upgrade");
  // …but the license never expires: an old build still runs long after.
  assert.equal(entitledToVersion(personal, iat, pastWindow + 999), true);

  // A lapsed business subscription can't run at all.
  const business = { ...personal, licenseClass: "business" as const, exp: iat + 1000 };
  assert.equal(entitledToVersion(business, iat, iat + 2000), false, "cancelled subscription is dead");
});

test("storage quota scales with seats and flags warn/over-limit", () => {
  const perSeat = PLANS["hosted-seat"].storageBytesPerSeat;
  const limit = storageLimitBytes("hosted-seat", 3);
  assert.equal(limit, perSeat * 3);

  const ok = quotaStatus(perSeat, limit); // 1/3 used
  assert.equal(ok.warn, false);
  assert.equal(ok.overLimit, false);

  const nearing = quotaStatus(limit * 0.85, limit);
  assert.equal(nearing.warn, true, "≥80% warns");
  assert.equal(nearing.overLimit, false);

  const full = quotaStatus(limit, limit);
  assert.equal(full.overLimit, true, "at the limit blocks new uploads");

  assert.equal(canStore(limit - 100, 100, limit), true);
  assert.equal(canStore(limit - 100, 101, limit), false);
});

test("billing stub maps a Stripe subscription event to an entitlement", () => {
  const store = new billing.EntitlementStore();
  assert.equal(billing.verifySignature("{}", "sig_x"), true);
  assert.equal(billing.verifySignature("{}", undefined), false);
  const ent = billing.applyEvent(store, {
    id: "evt_1",
    type: "customer.subscription.updated",
    data: {
      object: {
        customer: "cus_1",
        priceKey: "amed_hosted_monthly",
        quantity: 4,
        currentPeriodEnd: 2_000_000,
        subject: "team@x.com",
      },
    },
  });
  assert.equal(ent?.tier, "hosted-seat");
  assert.equal(ent?.seats, 4);
  assert.equal(store.get("cus_1")?.seats, 4);
});
