import { describe, expect, it } from "vitest";
import { PACKAGE_NAME } from "./index.js";

describe("design-system skeleton", () => {
  it("exports its package name", () => {
    expect(PACKAGE_NAME).toBe("@humanagi/design-system");
  });
});
