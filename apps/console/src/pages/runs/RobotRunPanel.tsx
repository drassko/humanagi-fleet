import { EmptyState } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { MapPin } from "lucide-react";
import { peopleApi } from "../people-api";
import { RunProgressSection } from "./RunProgressSection";
import { latestRunKey, runsApi } from "./runs-api";

/**
 * The robot dashboard's "Points of interest" panel (F-18b §10): the robot's
 * newest dispatched run, open or ended, with its progress and a link to the run
 * page; the empty state for a robot with no dispatched run.
 */
export function RobotRunPanel({
  siteId,
  robotId,
  robotName,
}: {
  siteId: string;
  robotId: string;
  robotName: string;
}) {
  const latest = useQuery({
    queryKey: latestRunKey(siteId, robotId),
    queryFn: () => runsApi.latest(siteId, robotId),
  });
  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const timeZone = sites.data?.items.find((x) => x.id === siteId)?.timezone ?? "UTC";
  const run = latest.data;
  if (run === undefined) {
    return (
      <p role="status" className="text-body text-hf-secondary">
        Loading the points of interest…
      </p>
    );
  }
  if (run === null) return <EmptyState icon={MapPin} title="No dispatched run yet." />;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-small text-hf-secondary">
        <Link className="text-hf-accent underline" to={`/routes/${siteId}/runs/${run.id}`}>
          {run.routeName} · r{run.routeVersion}
        </Link>
      </p>
      <RunProgressSection
        siteId={siteId}
        runId={run.id}
        robotName={robotName}
        timeZone={timeZone}
      />
    </div>
  );
}
