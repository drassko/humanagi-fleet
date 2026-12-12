import { describe, expect, it } from "vitest";
import { SERVICE_NAME } from "./index.js";

describe("robot-link skeleton", () => {
  it("exports its service name", () => {
    expect(SERVICE_NAME).toBe("robot-link");
  });
});
