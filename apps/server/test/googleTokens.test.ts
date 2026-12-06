import { expect, it } from "vitest";
import { decryptToken, encryptToken } from "../src/domain/google/tokens.ts";

const secret = "unit-test-app-secret-0123456789abcdef";
const plain = "refresh-token-abc";

it("round-trips a token without leaking it in the cipher", () => {
  const cipher = encryptToken(plain, secret);
  expect(decryptToken(cipher, secret)).toBe(plain);
  expect(cipher).not.toContain(plain);
});

it("rejects a changed cipher", () => {
  const cipher = encryptToken(plain, secret);
  const changed = (cipher[0] === "A" ? "B" : "A") + cipher.slice(1);
  expect(() => decryptToken(changed, secret)).toThrow();
});

it("rejects a different secret", () => {
  const cipher = encryptToken(plain, secret);
  expect(() => decryptToken(cipher, "another-test-secret-0123456789abcdef")).toThrow();
});
