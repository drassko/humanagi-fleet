/**
 * The history reads (F-14b Technical Plan §5, plan item 11): one read per
 * applied period, cancelled when a newer Apply supersedes it, and the moment
 * read on the slider's release.
 */
import { useQuery } from "@tanstack/react-query";
import { mapsApi, type History, type HistoryAt } from "../pages/maps/maps-api";

export interface AppliedPeriod {
  from: number;
  to: number;
  robots: readonly string[];
}

/**
 * One period read. `part` "events" is the second read (F14b-R4's fallback,
 * applied after the page measurement): asked for once the first has answered
 * (`enabled`), so paths and state spans draw without waiting for it.
 */
export function useHistory(
  siteId: string | undefined,
  applied: AppliedPeriod | null,
  part: "main" | "events" = "main",
  enabled = true,
) {
  const robots = [...(applied?.robots ?? [])].sort();
  return useQuery<History>({
    queryKey: [
      part === "events" ? "history-events" : "history",
      siteId ?? "",
      applied?.from ?? 0,
      applied?.to ?? 0,
      robots.join(","),
    ],
    // TanStack Query aborts the signal when the key changes: one read in flight per tab (F14b-R3).
    queryFn: ({ signal }) =>
      mapsApi.history(
        siteId ?? "",
        new Date(applied?.from ?? 0).toISOString(),
        new Date(applied?.to ?? 0).toISOString(),
        robots,
        signal,
        part,
      ),
    enabled: enabled && siteId !== undefined && applied !== null && robots.length > 0,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    retry: false,
  });
}

export function useHistoryAt(
  siteId: string | undefined,
  t: number | null,
  robots: readonly string[],
) {
  const ids = [...robots].sort();
  return useQuery<HistoryAt>({
    queryKey: ["history-at", siteId ?? "", t ?? 0, ids.join(",")],
    queryFn: () => mapsApi.historyAt(siteId ?? "", new Date(t ?? 0).toISOString(), ids),
    enabled: siteId !== undefined && t !== null && ids.length > 0,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
    retry: false,
  });
}
