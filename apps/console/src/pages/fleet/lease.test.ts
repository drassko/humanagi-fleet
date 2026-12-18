// Synthetic test data (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import { isOnline, leaseEndsAt, statusOf } from "./lease";

const NOW = Date.parse("2026-12-18T10:00:00.000Z");
const until = (ms: number) => new Date(NOW + ms).toISOString();

describe("isOnline (F-10 Technical Plan §4)", () => {
  it("is online while connected and before the lease end", () => {
    expect(isOnline({ connected: true, onlineUntil: until(1_000) }, NOW, 0)).toBe(true);
    expect(isOnline({ connected: true, onlineUntil: until(0) }, NOW, 0)).toBe(false);
    expect(isOnline({ connected: false, onlineUntil: until(60_000) }, NOW, 0)).toBe(false);
    expect(isOnline({ connected: true, onlineUntil: null }, NOW, 0)).toBe(false);
  });

  it("corrects the browser's clock by the server-time offset", () => {
    const robot = { connected: true, onlineUntil: until(10_000) };
    // The browser is 20 s behind the server: the lease has run out on the server's clock.
    expect(isOnline(robot, NOW, 20_000)).toBe(false);
    // The browser is 20 s ahead: the lease still runs.
    expect(isOnline(robot, NOW + 20_000, -20_000)).toBe(true);
    expect(leaseEndsAt(robot, 5_000)).toBe(NOW + 5_000);
  });
});

describe("statusOf", () => {
  it("is Offline when not online, else the activity; unknown activity reads Idle", () => {
    expect(statusOf({ activity: "inspecting" }, false)).toBe("offline");
    expect(statusOf({ activity: "guiding" }, true)).toBe("guiding");
    expect(statusOf({ activity: null }, true)).toBe("idle");
    expect(statusOf({ activity: "dancing" }, true)).toBe("idle");
  });
});
