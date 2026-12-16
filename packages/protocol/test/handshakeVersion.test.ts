import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ClientProductSchema,
  DRAFT_SCHEMA_VERSION,
  HelloSchema,
  PRODUCT_SCHEMA_VERSIONS,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SHEET_SCHEMA_VERSION,
  expectedSchemaFor,
  schemaCompatible,
} from "../src/index.ts";

test("PRODUCT_SCHEMA_VERSIONS and expectedSchemaFor track each client product independently", () => {
  assert.equal(PRODUCT_SCHEMA_VERSIONS.redline, SCHEMA_VERSION);
  assert.equal(PRODUCT_SCHEMA_VERSIONS.draft, DRAFT_SCHEMA_VERSION);
  assert.equal(PRODUCT_SCHEMA_VERSIONS.sequence, SHEET_SCHEMA_VERSION);
  assert.equal(expectedSchemaFor(), SCHEMA_VERSION);
  assert.equal(expectedSchemaFor("redline"), SCHEMA_VERSION);
  assert.equal(expectedSchemaFor("draft"), DRAFT_SCHEMA_VERSION);
  assert.equal(expectedSchemaFor("sequence"), SHEET_SCHEMA_VERSION);
});

test("HelloSchema accepts both legacy hellos and product-tagged hellos", () => {
  const base = {
    t: "hello" as const,
    protocol: PROTOCOL_VERSION,
    schemaVersion: SCHEMA_VERSION,
    room: "doc:p1/d1",
    clientId: "c1",
    token: "tok",
    presence: { name: "Ada", color: "#08f" },
  };
  assert.equal(HelloSchema.safeParse(base).success, true);

  for (const product of ClientProductSchema.options) {
    assert.equal(
      HelloSchema.safeParse({
        ...base,
        product,
        productSchemaVersion: PRODUCT_SCHEMA_VERSIONS[product],
      }).success,
      true,
    );
  }

  assert.equal(HelloSchema.safeParse({ ...base, product: "unknown" }).success, false);
});

test("schemaCompatible checks productSchemaVersion when product is provided and stays back-compat when omitted", () => {
  assert.equal(schemaCompatible("1.0.0"), true);
  assert.equal(schemaCompatible("2.0.0"), false);
  assert.equal(schemaCompatible(""), false);

  assert.equal(schemaCompatible("1.0.0", "draft", DRAFT_SCHEMA_VERSION), true);
  assert.equal(schemaCompatible("1.0.0", "sequence", SHEET_SCHEMA_VERSION), true);
  assert.equal(schemaCompatible("1.0.0", "draft", "2.0.0"), false);
  assert.equal(schemaCompatible("1.0.0", "sequence", "2.0.0"), false);
  assert.equal(schemaCompatible("2.0.0", "redline", "1.5.0"), true);
  assert.equal(schemaCompatible("1.0.0", "draft"), true);
});
