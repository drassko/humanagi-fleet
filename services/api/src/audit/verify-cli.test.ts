import { describe, expect, it } from "vitest";
import { parseArgs } from "./verify-cli.js";

describe("verify-cli arguments", () => {
  it("reads repeated --anchors and --from-anchor, ignoring a leading --", () => {
    expect(
      parseArgs([
        "--",
        "--anchors",
        "a.ndjson",
        "--anchors",
        "b.ndjson",
        "--from-anchor",
        "c.ndjson",
      ]),
    ).toEqual({
      anchors: ["a.ndjson", "b.ndjson"],
      fromAnchor: "c.ndjson",
    });
    expect(parseArgs([])).toEqual({ anchors: [] });
  });

  it("refuses an unknown or incomplete argument", () => {
    expect(parseArgs(["--tenant", "x"])).toMatch(/^Unknown or incomplete argument/);
    expect(parseArgs(["--anchors"])).toMatch(/^Unknown or incomplete argument/);
  });
});
