/**
 * The words of a run's POI progress (F-18b §4): the API returns reason codes
 * and their parameters; these are the sentences. A run's own ending reuses
 * runReasonText, so a reason reads the same on the run page and in its rows.
 */
import type { PoiProgressRow } from "@humanagi/design-system";
import type { Reason, RunProgress, StopRow } from "@humanagi/shared/missions/progress";
import { runReasonText } from "../routes/dispatch-text";

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** One reason as a sentence; `robot` names the robot in run endings. */
export function reasonText(r: Reason, robot = "The robot"): string {
  const ending = (reason: string | null): string => {
    const t = runReasonText(reason, robot);
    return t === "" ? "" : ` ${t}`;
  };
  switch (r.code) {
    case "uploading":
      return `Uploading ${r.params.verified} of ${r.params.total}`;
    case "will_not_arrive":
      return `${plural(r.params.listed, "capture", "captures")} will not arrive`;
    case "awaiting_analysis":
      return "Waiting for analysis";
    case "captures_lost":
      return `${plural(r.params.count, "capture", "captures")} lost`;
    case "skipped":
      return r.params.more > 0 ? `${r.params.reason} (+${r.params.more} more)` : r.params.reason;
    case "run_never_started":
      return `Run never started.${ending(r.params.missionReason)}`;
    case "uploads_not_supported":
      return "Uploads from this robot are not supported yet (F-34)";
    case "uploads_ended":
      return `Uploads ended before this POI was reported.${ending(r.params.missionReason)}`;
    case "end_unobserved":
      return `The run ended without the robot reporting how.${ending(r.params.missionReason)}`;
    case "run_ended":
      return `Not captured: the run ${r.params.missionStatus === "aborted" ? "aborted" : "failed"}.${ending(r.params.missionReason)}`;
    case "completed_without_record":
      return "The run completed, but the robot recorded no capture or skip here";
    case "tasks_skipped":
      return `${plural(r.params.count, "task", "tasks")} skipped`;
  }
}

/** What opening a row lists: lost captures and skipped tasks with their reasons. */
function details(row: StopRow): string[] {
  return [
    ...row.lost.map((l) => `Capture lost: ${l.reason === "" ? "no reason given" : l.reason}`),
    ...row.skips.map((k) => `Skipped${k.slot === null ? "" : ` (${k.slot})`}: ${k.reason}`),
  ];
}

/** The design system's rows for a run's progress. */
export function progressRows(p: RunProgress, robot = "The robot"): PoiProgressRow[] {
  return p.rows.map((row) => ({
    id: row.poiId,
    name: row.poiName ?? `Unknown POI (node ${row.nodeId})`,
    state: row.state,
    reason: row.reason === null ? null : reasonText(row.reason, robot),
    extras: row.extra.map((e) => reasonText(e, robot)),
    details: details(row),
  }));
}
