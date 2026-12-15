// Synthetic test data: example domains only (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { domainAllowed, emailDomain, normalizeDomain, parseDomainList } from "./domains.js";

describe("email domains (F-31 decision 19)", () => {
  it("normalizes case, a trailing dot and IDNA", () => {
    expect(normalizeDomain("Example.TEST.")).toBe("example.test");
    expect(normalizeDomain("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizeDomain("localhost")).toBeNull();
    expect(normalizeDomain("-bad.example")).toBeNull();
    expect(normalizeDomain("a..example")).toBeNull();
  });

  it("matches exactly, never subdomains or parents", () => {
    const domains = ["example.test"];
    expect(domainAllowed("Ana@EXAMPLE.test", domains)).toBe(true);
    expect(domainAllowed("ana@example.test.", domains)).toBe(true);
    expect(domainAllowed("ana@mail.example.test", domains)).toBe(false);
    expect(domainAllowed("ana@test", domains)).toBe(false);
    expect(domainAllowed("ana@bücher.example", ["xn--bcher-kva.example"])).toBe(true);
    expect(emailDomain("no-at-sign")).toBeNull();
  });

  it("parses a list, de-duplicating, and names the first invalid entry", () => {
    expect(parseDomainList("Example.test, example.test,acme.example")).toEqual({
      domains: ["example.test", "acme.example"],
    });
    expect(parseDomainList("example.test,not a domain")).toEqual({ invalid: "not a domain" });
  });
});
