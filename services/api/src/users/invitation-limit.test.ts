import { describe, expect, it } from "vitest";
import { RateLimitedError } from "../plugins/problem.js";
import { createInvitationLimit } from "./invitation-limit.js";

describe("the invitation limit (F-31 decision 17)", () => {
  it("allows the limit per person per hour, then refuses with the wait", () => {
    let t = new Date("2026-12-17T10:00:00Z");
    const limit = createInvitationLimit(2, () => t);
    limit.take("a");
    limit.take("a");
    limit.take("b");
    let refused: unknown;
    try {
      limit.take("a");
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(RateLimitedError);
    expect((refused as RateLimitedError).retryAfterSeconds).toBe(3600);
    t = new Date("2026-12-17T11:00:01Z");
    expect(() => limit.take("a")).not.toThrow();
  });
});
