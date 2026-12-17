import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { makeTestCa } from "./testing/ca.js";
import {
  decodeEnrollmentToken,
  encodeEnrollmentToken,
  secretHash,
  spkiPin,
  TokenFormatError,
} from "./token.js";

interface Vectors {
  secret_base64url: string;
  pin: string;
  tenantId: string;
  tokenId: string;
  valid: { name: string; host: string; token: string }[];
  invalid: { name: string; token: string; code: string }[];
}

const vectors = JSON.parse(
  readFileSync(new URL("../fixtures/synthetic/token-vectors.json", import.meta.url), "utf8"),
) as Vectors;

describe("enrollment token", () => {
  it.each(vectors.valid)("decodes the vector: $name", ({ host, token }) => {
    const t = decodeEnrollmentToken(token);
    expect(t.tenantId).toBe(vectors.tenantId);
    expect(t.tokenId).toBe(vectors.tokenId);
    expect(t.secret.toString("base64url")).toBe(vectors.secret_base64url);
    expect(t.host).toBe(host);
    expect(t.pin).toBe(vectors.pin);
    expect(encodeEnrollmentToken(t)).toBe(token);
  });

  it.each(vectors.invalid)("refuses the vector: $name", ({ token, code }) => {
    expect(() => decodeEnrollmentToken(token)).toThrow(expect.objectContaining({ code }));
  });

  it("has exactly seven fields, none containing a dot", () => {
    const token = vectors.valid[0]?.token ?? "";
    expect(token.split(".")).toHaveLength(7);
  });

  it("catches every single-character change with the check", () => {
    const token = vectors.valid[1]?.token ?? "";
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (let i = 0; i < token.length; i += 1) {
      if (token[i] === ".") continue;
      const other = [...alphabet].find((c) => c !== token[i]) ?? "A";
      const changed = token.slice(0, i) + other + token.slice(i + 1);
      expect(() => decodeEnrollmentToken(changed), `position ${i}`).toThrow(TokenFormatError);
    }
  });

  it("ignores surrounding whitespace from a paste", () => {
    const token = vectors.valid[0]?.token ?? "";
    expect(decodeEnrollmentToken(`  ${token}\n`).host).toBe(vectors.valid[0]?.host);
  });

  it("refuses to encode a bad secret, host or pin", () => {
    const base = decodeEnrollmentToken(vectors.valid[0]?.token ?? "");
    expect(() => encodeEnrollmentToken({ ...base, secret: Buffer.alloc(16) })).toThrow(
      TokenFormatError,
    );
    expect(() => encodeEnrollmentToken({ ...base, host: "robots.example.test" })).toThrow(
      TokenFormatError,
    );
    expect(() => encodeEnrollmentToken({ ...base, pin: "short" })).toThrow(TokenFormatError);
  });

  it("pins a CA by its public key, and hashes secrets with SHA-256", async () => {
    const ca = await makeTestCa();
    const pin = spkiPin(ca.rootPem);
    expect(Buffer.from(pin, "base64url")).toHaveLength(32);
    expect(spkiPin(ca.intermediatePem)).not.toBe(pin);
    expect(secretHash(Buffer.alloc(32, 7))).toHaveLength(32);
  });
});
