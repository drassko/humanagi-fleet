import { describe, expect, it } from "vitest";
import { parseArgs } from "./cli.js";
import { CODE_ALPHABET, CODE_LENGTH, generateCode } from "./credential.js";

describe("generateCode (F-04, Technical Plan §8)", () => {
  it("is 20 characters from the unambiguous alphabet, so it meets the realm's length(14) policy", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateCode();
      expect(code).toHaveLength(CODE_LENGTH);
      expect([...code].every((ch) => CODE_ALPHABET.includes(ch))).toBe(true);
    }
    expect(CODE_LENGTH).toBeGreaterThanOrEqual(14);
    expect(CODE_ALPHABET).not.toMatch(/[0O1lI]/);
  });

  it("does not repeat", () => {
    const codes = new Set(Array.from({ length: 500 }, generateCode));
    expect(codes.size).toBe(500);
  });
});

describe("the provision command line", () => {
  it("parses each command, ignoring pnpm's leading --", () => {
    expect(
      parseArgs([
        "--",
        "tenant:create",
        "--name",
        "Plant",
        "--alias",
        "plant",
        "--admin-email",
        "a@b.test",
        "--admin-first-name",
        "A",
        "--admin-last-name",
        "B",
        "--json",
      ]),
    ).toEqual({
      command: "tenant:create",
      values: {
        name: "Plant",
        alias: "plant",
        "admin-email": "a@b.test",
        "admin-first-name": "A",
        "admin-last-name": "B",
      },
      json: true,
    });
  });

  it("names missing and unknown flags", () => {
    expect(parseArgs(["person:reset-credentials"])).toBe("person:reset-credentials needs --email");
    expect(parseArgs(["platform:create-super-admin", "--name", "x"])).toContain(
      "Unknown or incomplete argument",
    );
    expect(parseArgs(["nope"])).toContain("Usage");
  });
});
