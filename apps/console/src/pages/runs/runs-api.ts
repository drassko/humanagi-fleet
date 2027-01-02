/** The run endpoints as the console calls them (F-18a design §7; F-18b §5). */
import type { RunProgress } from "@humanagi/shared/missions/progress";
import { call } from "../people-api";

export type { RunProgress, StopRow, Reason } from "@humanagi/shared/missions/progress";

export type MissionStatus =
  "dispatched" | "running" | "paused" | "completed" | "aborted" | "failed";

export interface SentCapture {
  stop: number;
  poiId: string;
  step: number;
  slot: string;
  action: string;
  values: Record<string, unknown>;
}

/** One dispatched run, as `GET /v1/sites/{siteId}/runs/{runId}` answers it. */
export interface RunView {
  id: string;
  robotId: string;
  missionStatus: MissionStatus;
  missionReason: string | null;
  missionEndedAt: string | null;
  dataStatus: "awaiting_files" | "all_accounted_for" | "abandoned";
  routeId: string;
  routeName: string;
  routeVersion: number;
  mapVersion: number;
  thermalRange: string | null;
  delivery: {
    state: "offered" | "written" | "rejected" | "expired";
    reason: string | null;
    deadline: string;
  } | null;
  versionOnRobot: number | null;
  sent: { captures?: SentCapture[]; thermalRange?: string | null } | null;
  dispatchedBy: { personId: string; name: string | null };
  createdAt: string;
}

/**
 * Every run query of a site sits under ["runs", siteId], so `site.run.changed`
 * reloads them with one key (LiveProvider's registry writes the same key).
 */
export const runKey = (siteId: string, runId: string) => ["runs", siteId, runId] as const;

/**
 * F-18b: a run's POI progress. Every progress query of a site sits under
 * ["runs", siteId, "progress"], so uploads (robot.captures.changed, debounced per
 * robot) reload them with one prefix; `site.run.changed` reloads them with ["runs", siteId].
 */
export const progressKey = (siteId: string, runId: string) =>
  ["runs", siteId, "progress", runId] as const;
export const progressPrefix = (siteId: string) => ["runs", siteId, "progress"] as const;
/** F-18b: a robot's latest dispatched run (the robot dashboard's POI panel). */
export const latestRunKey = (siteId: string, robotId: string) =>
  ["runs", siteId, "latest", robotId] as const;

export const runsApi = {
  run: (siteId: string, runId: string) => call<RunView>(`/v1/sites/${siteId}/runs/${runId}`),
  progress: (siteId: string, runId: string) =>
    call<RunProgress>(`/v1/sites/${siteId}/runs/${runId}/progress`),
  /** The robot's newest dispatched run, or null. */
  latest: async (siteId: string, robotId: string): Promise<RunView | null> => {
    const page = await call<{ items: RunView[] }>(
      `/v1/sites/${siteId}/runs?robotId=${encodeURIComponent(robotId)}&limit=1`,
    );
    return page.items[0] ?? null;
  },
};
