import { describe, expect, it } from "vitest";
import { SIGNED_LINK_TTL_S } from "@humanagi/shared/files";
import {
  capturesQuery,
  LINK_REFRESH_MS,
  robotCapturesKey,
  robotUploadsKey,
  uploadsQuery,
} from "./capture-api";

const SITE = "5a1e0c4b-7d2a-4f3e-8b6c-1a2b3c4d5e01";
const ROBOT = "0b000000-0000-4000-8000-000000000001";

describe("capture queries (F-12 §10)", () => {
  it("are keyed by robot and read again at 80 % of a link's lifetime, only while visible", () => {
    expect(LINK_REFRESH_MS).toBe(SIGNED_LINK_TTL_S * 800);
    for (const [q, key] of [
      [capturesQuery(SITE, ROBOT), robotCapturesKey(ROBOT)],
      [uploadsQuery(SITE, ROBOT), robotUploadsKey(ROBOT)],
    ] as const) {
      expect(q.queryKey).toEqual(key);
      expect(q.refetchInterval).toBe(LINK_REFRESH_MS);
      expect(q.refetchIntervalInBackground).toBe(false);
      expect(q.enabled).toBe(true);
    }
  });

  it("wait for the robot's site", () => {
    expect(capturesQuery(undefined, ROBOT).enabled).toBe(false);
    expect(uploadsQuery(undefined, ROBOT).enabled).toBe(false);
  });
});
