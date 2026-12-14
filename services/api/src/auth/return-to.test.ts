import { describe, expect, it } from "vitest";
import { safeReturnTo, withSignedIn } from "./return-to.js";

const ORIGIN = "https://console.example.test";

describe("return_to (§2)", () => {
  it.each([
    ["/", "/"],
    ["/fleet", "/fleet"],
    ["/robots/q-07", "/robots/q-07"],
    ["/fleet?signed_in=1", "/fleet"],
    [`${ORIGIN}/fleet`, "/fleet"],
    // User info is dropped: only the path on our own origin is kept.
    ["https://user@console.example.test/fleet", "/fleet"],
  ])("keeps %s as %s", (raw, kept) => {
    expect(safeReturnTo(raw, ORIGIN)).toBe(kept);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["another origin", "https://evil.example/fleet"],
    ["protocol-relative", "//evil.example/fleet"],
    ["a backslash", "/\\evil.example"],
    ["backslashes only", "\\\\evil.example"],
    ["an encoded slash", "/%2F%2Fevil.example"],
    ["an encoded backslash", "/%5cevil.example"],
    ["a tab", "/\tevil"],
    ["a newline", "/fleet\nSet-Cookie: x"],
    ["the API", "/v1/me"],
    ["the API root", "/v1"],
    ["the API through dot segments", "/fleet/../v1/auth/logout"],
    ["the API through encoded dots", "/%2e%2e/v1/me"],
    ["Keycloak", "/auth/realms/humanagi/account"],
    ["javascript:", "javascript:alert(1)"],
    ["a data URL", "data:text/html,x"],
    ["an unknown query", "/fleet?next=https://evil.example"],
    ["http on the same host", "http://console.example.test/fleet"],
    ["another port", "https://console.example.test:8443/fleet"],
  ])("refuses %s", (_name, raw) => {
    expect(safeReturnTo(raw, ORIGIN)).toBe("/");
  });

  it("drops a fragment", () => {
    expect(safeReturnTo("/fleet#x", ORIGIN)).toBe("/fleet");
  });

  it("appends signed_in=1", () => {
    expect(withSignedIn("/fleet")).toBe("/fleet?signed_in=1");
    expect(withSignedIn("/")).toBe("/?signed_in=1");
  });
});
