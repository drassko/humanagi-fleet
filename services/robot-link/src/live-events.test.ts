import { describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@humanagi/shared/live";
import { liveEventHandler } from "./live-events.js";

// Synthetic IDs (fixture policy: protocol messages, no physics).
const BASE: LiveEvent = {
  v: 1,
  type: "test.ping",
  tenantId: "00000000-0000-4000-8000-0000000000a1",
  siteId: "00000000-0000-4000-8000-0000000000c1",
  robotId: "00000000-0000-4000-8000-0000000000b1",
  at: "2026-12-23T10:00:00.000Z",
};

function handler() {
  const cache = { reloadSoon: vi.fn() };
  const commands = { wake: vi.fn() };
  return { h: liveEventHandler({ cache, commands }), cache, commands };
}

describe("liveEventHandler", () => {
  it("reloads the cache on a certificate change", () => {
    const { h, cache, commands } = handler();
    h.onEvent({ ...BASE, type: "robot.certificate.changed" });
    expect(cache.reloadSoon).toHaveBeenCalledTimes(1);
    expect(commands.wake).not.toHaveBeenCalled();
  });

  it("reloads the cache when a robot is moved (F-14a)", () => {
    const { h, cache } = handler();
    h.onEvent({ ...BASE, type: "robot.moved" });
    expect(cache.reloadSoon).toHaveBeenCalledTimes(1);
  });

  it("wakes the robot's command delivery on a queued command", () => {
    const { h, cache, commands } = handler();
    h.onEvent({
      ...BASE,
      type: "robot.command.queued",
      commandId: "00000000-0000-4000-8000-0000000000d1",
    });
    expect(commands.wake).toHaveBeenCalledWith(BASE.tenantId, BASE.robotId);
    expect(cache.reloadSoon).not.toHaveBeenCalled();
  });

  it("reloads the cache on a gap", () => {
    const { h, cache } = handler();
    h.onGap();
    expect(cache.reloadSoon).toHaveBeenCalledTimes(1);
  });

  it("ignores other events", () => {
    const { h, cache, commands } = handler();
    h.onEvent({ ...BASE, type: "robot.state" });
    expect(cache.reloadSoon).not.toHaveBeenCalled();
    expect(commands.wake).not.toHaveBeenCalled();
  });
});
