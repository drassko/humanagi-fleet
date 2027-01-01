import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSigningKey, keyIdOf, loadSigningKey, signingKey } from "./key.js";

const pair = () => generateKeyPairSync("ed25519");

describe("the signing key", () => {
  it("signs bytes so the raw public key verifies them, and derives the key ID", () => {
    const { privateKey, publicKey } = pair();
    const k = signingKey(privateKey.export({ format: "pem", type: "pkcs8" }).toString());
    if (!isSigningKey(k)) throw new Error(k.missing);
    const bytes = new Uint8Array([1, 2, 3]);
    expect(verify(null, bytes, publicKey, k.sign(bytes))).toBe(true);
    expect(k.publicKeyRaw).toHaveLength(32);
    expect(k.keyId).toBe(keyIdOf(k.publicKeyRaw));
    expect(k.keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is missing, not fatal, when the file is absent or not Ed25519", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signing-"));
    expect(await loadSigningKey(dir)).toEqual({ missing: `the signing key is not in ${dir}` });
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    writeFileSync(join(dir, "signing-key.pem"), rsa.export({ format: "pem", type: "pkcs8" }));
    expect(await loadSigningKey(dir)).toEqual({ missing: "the signing key is not Ed25519" });
    expect(signingKey("not a key")).toEqual({ missing: "the signing key cannot be read" });
  });
});
