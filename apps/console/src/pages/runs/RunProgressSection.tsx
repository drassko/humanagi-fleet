import { Notice, PoiProgress } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { siteTime } from "../maps/MapsPage";
import { progressRows } from "./progress-text";
import { progressKey, runsApi } from "./runs-api";

/**
 * A dispatched run's points of interest (F-18b §10): "POI n of m", the notices
 * for references that match no stop and for a run still waiting for files, and
 * the rows. Reloads on uploads and run changes (LiveProvider).
 */
export function RunProgressSection({
  siteId,
  runId,
  robotName,
  timeZone,
}: {
  siteId: string;
  runId: string;
  robotName: string;
  timeZone: string;
}) {
  const progress = useQuery({
    queryKey: progressKey(siteId, runId),
    queryFn: () => runsApi.progress(siteId, runId),
  });
  const p = progress.data;
  if (progress.isError) {
    return (
      <Notice tone="error" title="Progress unavailable">
        The run&apos;s points of interest could not be loaded.
      </Notice>
    );
  }
  if (p === undefined) {
    return (
      <p role="status" className="text-body text-hf-secondary">
        Loading the points of interest…
      </p>
    );
  }
  const unmatched = p.unmatched.length;
  return (
    <div className="flex flex-col gap-3">
      {p.waitingSince !== null ? (
        <Notice
          tone="info"
          title={`No report from ${robotName} since ${siteTime(p.waitingSince, timeZone)}`}
        >
          The run has ended and files are still owed. Points of interest without evidence stay
          Pending until they arrive.
        </Notice>
      ) : null}
      {unmatched > 0 ? (
        <Notice
          tone="info"
          title={`${unmatched} ${unmatched === 1 ? "capture or skip" : "captures and skips"} not matched to a POI of this route`}
        >
          {p.unmatched.map((u) => `${u.kind}: ${u.ref ?? "no reference"}`).join(" · ")}
        </Notice>
      ) : null}
      <PoiProgress rows={progressRows(p, robotName)} counted={p.counted} total={p.total} />
    </div>
  );
}
