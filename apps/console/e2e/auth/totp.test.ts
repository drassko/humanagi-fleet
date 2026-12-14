import { describe, expect, it } from "vitest";
import { base32Decode, totp } from "./totp";

// RFC 6238 Appendix B test vectors (SHA-1, 8 digits, secret "12345678901234567890").
const SECRET = Buffer.from("12345678901234567890");

describe("totp", () => {
  it.each([
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
  ])("matches RFC 6238 at %i s", (seconds, code) => {
    expect(totp(SECRET, seconds * 1000, 8)).toBe(code);
  });

  it("decodes Base32 as Keycloak prints it", () => {
    expect(base32Decode("GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ").toString()).toBe(
      "12345678901234567890",
    );
  });
});
