/**
 * RFC 6238 one-time passwords (TOTP, HMAC-SHA1, 6 digits, 30 s), computed
 * from the secret Keycloak shows in manual mode (F-04, Technical Plan §14).
 * `node:crypto` only; no dependency.
 */
import { createHmac } from "node:crypto";

export const STEP_S = 30;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decodes Base32 (RFC 4648) as Keycloak prints it: groups of four, spaces allowed. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const index = ALPHABET.indexOf(ch);
    if (index === -1) throw new Error("not Base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The code for the step that contains `atMs`. */
export function totp(secret: Buffer, atMs: number = Date.now(), digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 1000 / STEP_S)));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, "0");
}

/** The time step of `atMs`; a code cannot be used twice in one step (Keycloak's policy). */
export const stepOf = (atMs: number = Date.now()): number => Math.floor(atMs / 1000 / STEP_S);
