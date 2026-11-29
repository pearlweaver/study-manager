// Access and refresh tokens at rest: AES-256-GCM with a key separated from
// other uses of APP_SECRET. The raw token never leaves this module.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

const keyOf = (secret: string) =>
  createHash("sha256").update("study-manager/google-oauth:" + secret).digest();

export function encryptToken(plain: string, secret: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const encrypted = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

export function decryptToken(cipher: string, secret: string): string {
  const raw = Buffer.from(cipher, "base64");
  if (raw.length <= IV_BYTES + TAG_BYTES) throw new Error("invalid token cipher");
  const decipher = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  const plain = Buffer.concat([
    decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
    decipher.final(), // GCM checks the tag here; a wrong key or tampering throws.
  ]);
  return plain.toString("utf8");
}
