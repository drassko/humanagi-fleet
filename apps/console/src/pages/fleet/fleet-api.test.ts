// Synthetic test data (CLAUDE.md §5.2).
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { FLEET_REREAD_MS, fleetQueryOptions, fleetRobotQueryOptions } from "./fleet-api";

describe("the 20 s re-read (F-10 Technical Plan §4)", () => {
  it("re-reads the fleet query every 20 s on screen 01", () => {
    expect(FLEET_REREAD_MS).toBe(20_000);
    expect(fleetQueryOptions(new QueryClient(), "all").refetchInterval).toBe(20_000);
  });

  it("re-reads a robot's row every 20 s only where asked (screen 02); screen 01 refills rows from the fleet read", () => {
    const id = "0b000000-0000-4000-8000-000000000001";
    expect(fleetRobotQueryOptions(id)).not.toHaveProperty("refetchInterval");
    expect(fleetRobotQueryOptions(id, true).refetchInterval).toBe(20_000);
    expect(fleetRobotQueryOptions(id).staleTime).toBe(Number.POSITIVE_INFINITY);
  });
});
