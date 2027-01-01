/** The run endpoints as the console calls them (F-18a design §7). */
import { call } from "../people-api";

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

export const runsApi = {
  run: (siteId: string, runId: string) => call<RunView>(`/v1/sites/${siteId}/runs/${runId}`),
};
