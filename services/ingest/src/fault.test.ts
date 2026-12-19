import { describe, expect, it } from "vitest";
import { FAULT_EXIT_CODE, faultHook } from "./fault.js";

describe("faultHook", () => {
  it("does nothing without the test hooks (no fault file configured)", () => {
    const exits: number[] = [];
    faultHook(
      undefined,
      (c) => exits.push(c),
      () => "exit-after-commit",
    )("exit-after-commit");
    expect(exits).toEqual([]);
  });

  it("exits at the point the file names, and only there", () => {
    const exits: number[] = [];
    const hook = faultHook(
      "/run/f",
      (c) => exits.push(c),
      () => "exit-after-readback\n",
    );
    hook("exit-after-staging");
    hook("exit-after-commit");
    expect(exits).toEqual([]);
    hook("exit-after-readback");
    expect(exits).toEqual([FAULT_EXIT_CODE]);
  });

  it("does nothing while the file is missing", () => {
    const exits: number[] = [];
    const hook = faultHook(
      "/run/f",
      (c) => exits.push(c),
      () => {
        throw new Error("ENOENT");
      },
    );
    hook("exit-after-staging");
    expect(exits).toEqual([]);
  });
});
