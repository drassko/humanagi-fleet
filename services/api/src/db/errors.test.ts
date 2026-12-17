import { describe, expect, it } from "vitest";
import { isLastAdminError } from "./errors.js";

describe("isLastAdminError", () => {
  it("matches P0001 with the last-admin hint only", () => {
    expect(isLastAdminError({ code: "P0001", hint: "humanagi:last-admin" })).toBe(true);
    expect(isLastAdminError({ code: "P0001", hint: "humanagi:tenant-context" })).toBe(false);
    expect(isLastAdminError({ code: "23505", hint: "humanagi:last-admin" })).toBe(false);
    expect(isLastAdminError(new Error("x"))).toBe(false);
    expect(isLastAdminError(null)).toBe(false);
  });
});
