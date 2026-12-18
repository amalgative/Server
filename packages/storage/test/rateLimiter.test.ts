import { test } from "node:test";
import assert from "node:assert/strict";
import { LinkRateLimiter } from "../src/publishedLinks.ts";

test("LinkRateLimiter enforces maxEntries cap under heavy key churn", () => {
  const limiter = new LinkRateLimiter({ perWindow: 5, windowMs: 60_000 }, 64);
  for (let i = 0; i < 500; i++) {
    assert.equal(limiter.allow(`hash-${i}`, 1_000 + i), true);
    assert.ok(limiter.size <= 64, `expected <= 64 entries, got ${limiter.size}`);
  }
  assert.equal(limiter.size, 64);

  // Advance past expiry window — sweep clears old entries before inserting.
  assert.equal(limiter.allow("fresh-hash", 200_000), true);
  assert.equal(limiter.size, 1);
});
