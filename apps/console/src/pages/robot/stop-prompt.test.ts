// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { needsNewStop } from "./stop-prompt";

const T = (s: number) => new Date(Date.parse("2026-12-18T10:00:00.000Z") + s * 1000).toISOString();
const expired = {
  commandId: "c0000000-0000-4000-8000-000000000001",
  state: "expired" as const,
  issuedAt: T(-60),
  expiresAt: T(-30),
  issuedBy: null,
};
const back = {
  latestStop: expired,
  connectedAt: T(-20),
  stateChangedAt: T(-10),
  activity: "inspecting",
};

describe("the send-a-new-stop prompt (F-10 Technical Plan §5)", () => {
  it("shows for a robot back online, still active, after its stop expired", () => {
    expect(needsNewStop(back, true)).toBe(true);
  });

  it("does not show while offline, or before the first status since reconnecting", () => {
    expect(needsNewStop(back, false)).toBe(false);
    expect(needsNewStop({ ...back, stateChangedAt: T(-25) }, true)).toBe(false);
  });

  it("does not show when the robot never left: connected before the stop expired", () => {
    expect(needsNewStop({ ...back, connectedAt: T(-40) }, true)).toBe(false);
  });

  it("does not show for a robot at rest, including one holding the stop's error", () => {
    for (const activity of ["error", "idle", "charging", "maintenance", "paused"]) {
      expect(needsNewStop({ ...back, activity }, true)).toBe(false);
    }
  });

  it("does not show for a stop that did not expire, or no stop", () => {
    expect(needsNewStop({ ...back, latestStop: { ...expired, state: "completed" } }, true)).toBe(
      false,
    );
    expect(needsNewStop({ ...back, latestStop: null }, true)).toBe(false);
  });
});
