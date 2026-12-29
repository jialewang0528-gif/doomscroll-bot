import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const FORMAT = /^sha256=([0-9a-f]{64})$/;

/** Lets a caller without even the shape of a signature be refused before any of its body is read. */
export function looksSigned(header: string | null): header is string {
  return FORMAT.test(header ?? "");
}

/** Checks Meta's X-Hub-Signature-256 over the exact bytes received. Malformed headers are simply false. */
export function validSignature(body: Uint8Array, header: string | null, appSecret: string): boolean {
  const hex = FORMAT.exec(header ?? "")?.[1];
  if (!hex) return false;
  return timingSafeEqual(createHmac("sha256", appSecret).update(body).digest(), Buffer.from(hex, "hex"));
}

/** Compares digests, so neither the content nor the length of the secret shows in the timing. */
export function sameSecret(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
