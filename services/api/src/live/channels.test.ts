import { describe, expect, it } from "vitest";
import { LIVE_CHANNELS } from "@humanagi/shared/live";
import { API_LIVE_CHANNELS } from "./channels.js";

describe("API_LIVE_CHANNELS (F-10 Goal 9)", () => {
  it("leaves out the position channel", () => {
    expect(API_LIVE_CHANNELS).not.toContain(LIVE_CHANNELS.pose);
    expect(API_LIVE_CHANNELS).not.toContain("hf_live_pose");
  });

  it("keeps every other channel", () => {
    const others = Object.values(LIVE_CHANNELS).filter((c) => c !== LIVE_CHANNELS.pose);
    expect([...API_LIVE_CHANNELS].sort()).toEqual(others.sort());
  });
});
