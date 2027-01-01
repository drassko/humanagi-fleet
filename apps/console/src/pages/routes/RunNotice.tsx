import { Notice } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { runKey, runsApi } from "../runs/runs-api";
import { DELIVERY_STATE_TEXT, MISSION_STATUS_TEXT, runReasonText } from "./dispatch-text";

export interface RunNoticeProps {
  siteId: string;
  runId: string;
  robotName: string;
}

/**
 * A dispatched run followed live on the version page (F-18a design §7): its
 * status, where its files are, the failure sentence if it fails, and a link to
 * the run page. `site.run.changed` reloads it (LiveProvider's registry).
 */
export function RunNotice({ siteId, runId, robotName }: RunNoticeProps) {
  const run = useQuery({
    queryKey: runKey(siteId, runId),
    queryFn: () => runsApi.run(siteId, runId),
  });
  const r = run.data;
  const link = (
    <Link className="text-hf-accent underline" to={`/routes/${siteId}/runs/${runId}`}>
      Open the run
    </Link>
  );
  if (r === undefined) {
    return (
      <p role="status" className="text-small text-hf-secondary">
        Run created for {robotName}. {link}
      </p>
    );
  }
  const status = MISSION_STATUS_TEXT[r.missionStatus] ?? r.missionStatus;
  if (r.missionStatus === "failed" || r.missionStatus === "aborted") {
    return (
      <div role="status">
        <Notice tone="error" title={`Run on ${robotName} ${status.toLowerCase()}`}>
          {runReasonText(r.missionReason, robotName)} {link}
        </Notice>
      </div>
    );
  }
  return (
    <div role="status">
      <Notice tone="info" title={`Run on ${robotName}: ${status}`}>
        {r.delivery === null ? null : (
          <>Files: {DELIVERY_STATE_TEXT[r.delivery.state] ?? r.delivery.state}. </>
        )}
        {r.versionOnRobot === null ? null : (
          <>
            Version on robot: <span className="font-data text-data">v{r.versionOnRobot}</span>.{" "}
          </>
        )}
        {link}
      </Notice>
    </div>
  );
}
