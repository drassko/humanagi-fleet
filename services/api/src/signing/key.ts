/**
 * The platform signing key (ADR-0027; F-18a design §4): Ed25519, one per install,
 * mounted read-only into `api` alone. `api` signs delivery offers with it; robots
 * get the public key in their enrollment answer. No other service holds it.
 *
 * A missing or unreadable key does not stop `api`: dispatch answers 503
 * `signing-unavailable` instead, as enrollment does for the robot CA (F-07).
 */
import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface SigningKey {
  /** 16 lowercase hex characters: the first 8 bytes of SHA-256(raw public key). */
  keyId: string;
  /** The raw 32-byte Ed25519 public key. */
  publicKeyRaw: Buffer;
  /** Ed25519 over `bytes` exactly as given. */
  sign(bytes: Uint8Array): Buffer;
}

export type SigningKeyOrMissing = SigningKey | { missing: string };

export function isSigningKey(k: SigningKeyOrMissing | undefined): k is SigningKey {
  return k !== undefined && !("missing" in k);
}

/** The key ID rule of DeliveryOffer.key_id. */
export function keyIdOf(publicKeyRaw: Uint8Array): string {
  return createHash("sha256").update(publicKeyRaw).digest("hex").slice(0, 16);
}

/** A signing key over a PEM private key already in memory (tests, and `loadSigningKey`). */
export function signingKey(privateKeyPem: string): SigningKeyOrMissing {
  let key: KeyObject;
  try {
    key = createPrivateKey(privateKeyPem);
  } catch {
    return { missing: "the signing key cannot be read" };
  }
  if (key.asymmetricKeyType !== "ed25519") return { missing: "the signing key is not Ed25519" };
  // The raw key is the last 32 bytes of its SPKI DER encoding.
  const publicKeyRaw = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  return {
    keyId: keyIdOf(publicKeyRaw),
    publicKeyRaw: Buffer.from(publicKeyRaw),
    sign: (bytes) => sign(null, bytes, key),
  };
}

/** Reads `signing-key.pem` from `dir`. */
export async function loadSigningKey(dir: string): Promise<SigningKeyOrMissing> {
  let pem: string;
  try {
    pem = await readFile(join(dir, "signing-key.pem"), "utf8");
  } catch {
    return { missing: `the signing key is not in ${dir}` };
  }
  return signingKey(pem);
}
