import * as fc from "fast-check";
import { expect, test } from "vitest";
import { sign } from "./payloads.fixture.ts";
import { sameSecret, validSignature } from "./signature.ts";

const SECRET = "test-meta-app-secret-value";
const bytes = fc.uint8Array({ maxLength: 500 });

test("accepts exactly what Meta signed", async () => {
  await fc.assert(fc.property(bytes, (body) => validSignature(body, sign(body), SECRET)));
});

test("matches a published HMAC-SHA256 vector", () => {
  const body = new TextEncoder().encode("The quick brown fox jumps over the lazy dog");
  expect(validSignature(body, "sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8", "key")).toBe(true);
});

test("changing any one byte breaks the signature", async () => {
  await fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 500 }), fc.nat(), fc.integer({ min: 1, max: 255 }), (body, at, flip) => {
    const changed = Uint8Array.from(body);
    changed[at % body.length]! ^= flip;
    return !validSignature(changed, sign(body), SECRET);
  }));
});

test("another secret is refused", async () => {
  await fc.assert(fc.property(bytes, (body) => !validSignature(body, sign(body, "another-secret-value"), SECRET)));
});

test("malformed headers are false and never throw", async () => {
  const body = new TextEncoder().encode("{}");
  const good = sign(body);
  const bad = [null, "", "sha256=", good.slice(0, -1), `${good}0`, `${good}\n`, ` ${good}`, good.toUpperCase(),
    good.replace("sha256=", "sha1="), good.slice(7), `${good},${good}`, `sha256=${"z".repeat(64)}`];
  for (const header of bad) expect(validSignature(body, header, SECRET), String(header)).toBe(false);
  await fc.assert(fc.property(fc.string({ unit: "binary" }), (header) => !validSignature(body, header, SECRET)));
});

test("secrets match only when identical, at any length", async () => {
  await fc.assert(fc.property(fc.string(), fc.string(), (a, b) => sameSecret(a, b) === (a === b)));
  await fc.assert(fc.property(fc.string(), (a) => sameSecret(a, a) && !sameSecret(`${a}x`, a)));
});
