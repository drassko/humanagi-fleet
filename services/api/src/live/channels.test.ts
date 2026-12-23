import { describe, expect, it } from "vitest";
import { LIVE_CHANNELS } from "@humanagi/shared/live";
import { API_LIVE_CHANNELS } from "./channels.js";

describe("API_LIVE_CHANNELS (F-14a)", () => {
  it("listens on every channel, the position and site channels included", () => {
    expect([...API_LIVE_CHANNELS].sort()).toEqual(Object.values(LIVE_CHANNELS).sort());
    expect(API_LIVE_CHANNELS).toContain("hf_live_pose");
    expect(API_LIVE_CHANNELS).toContain("hf_live_site");
  });
});
