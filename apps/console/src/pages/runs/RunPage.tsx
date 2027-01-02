import { DataTable, Notice } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Crosshair } from "lucide-react";
import { useWatchSites } from "../../shell/LiveProvider";
import { ShellPage } from "../../shell/states/states";
import { siteTime } from "../maps/MapsPage";
import { peopleApi } from "../people-api";
import { fleetRobotQueryOptions } from "../fleet/fleet-api";
import { DELIVERY_STATE_TEXT, MISSION_STATUS_TEXT, runReasonText } from "../routes/dispatch-text";
import { RunProgressSection } from "./RunProgressSection";
import { runKey, runsApi, type SentCapture } from "./runs-api";

const DATA_STATUS_TEXT: Record<string, string> = {
  awaiting_files: "Awaiting files",
  all_accounted_for: "All files accounted for",
  abandoned: "Abandoned",
};

/** A capture's settings, in data style: "emissivity 0.95 · frames 1". */
const valuesText = (v: Record<string, unknown>): string => {
  const parts = Object.entries(v).map(
    ([k, x]) => `${k} ${typeof x === "string" ? x : JSON.stringify(x)}`,
  );
  return parts.length === 0 ? "—" : parts.join(" · ");
};

/**
 * One dispatched run (F-18a design §7): its mission status and reason, its data
 * status, the route and map version, the thermal range, the delivery, "Version
 * on robot", its points of interest (F-18b) and what was sent per stop, aim step
 * and slot. Follows the run live.
 */
export function RunPage() {
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const siteId = params["siteId"] ?? "";
  const runId = params["runId"] ?? "";
  useWatchSites([siteId]);
  const run = useQuery({
    queryKey: runKey(siteId, runId),
    queryFn: () => runsApi.run(siteId, runId),
  });
  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const timeZone = sites.data?.items.find((x) => x.id === siteId)?.timezone ?? "UTC";
  const r = run.data;
  const robot = useQuery({ ...fleetRobotQueryOptions(r?.robotId ?? ""), enabled: r !== undefined });
  const robotName = robot.data?.robot.name ?? "The robot";
  const captures: SentCapture[] = r?.sent?.captures ?? [];

  return (
    <ShellPage
      title={r === undefined ? "Run" : `${r.routeName} · r${r.routeVersion} on ${robotName}`}
    >
      {run.isError ? (
        <Notice tone="error" title="Run not found">
          The run does not exist at this site, or you cannot see it.
        </Notice>
      ) : r === undefined ? (
        <p role="status" className="text-body text-hf-secondary">
          Loading the run…
        </p>
      ) : (
        <>
          <p className="text-small text-hf-secondary">
            <Link
              className="text-hf-accent underline"
              to={`/routes/${siteId}/${r.routeId}/versions/${r.routeVersion}`}
            >
              {r.routeName} · r{r.routeVersion}
            </Link>
            {" · "}
            <Link className="text-hf-accent underline" to={`/fleet/${r.robotId}`}>
              {robotName}
            </Link>
          </p>
          {r.missionStatus === "failed" || r.missionStatus === "aborted" ? (
            <Notice
              tone="error"
              title={`Run ${(MISSION_STATUS_TEXT[r.missionStatus] ?? r.missionStatus).toLowerCase()}`}
            >
              {runReasonText(r.missionReason, robotName)}
            </Notice>
          ) : null}
          <dl className="grid grid-cols-2 gap-2 text-body text-hf-primary sm:grid-cols-4">
            <div>
              <dt className="text-label text-hf-secondary uppercase">Mission</dt>
              <dd>{MISSION_STATUS_TEXT[r.missionStatus] ?? r.missionStatus}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Data</dt>
              <dd>{DATA_STATUS_TEXT[r.dataStatus] ?? r.dataStatus}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Files</dt>
              <dd>
                {r.delivery === null
                  ? "—"
                  : (DELIVERY_STATE_TEXT[r.delivery.state] ?? r.delivery.state)}
              </dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Version on robot</dt>
              <dd className="font-data text-data">
                {r.versionOnRobot === null ? "none yet" : `v${r.versionOnRobot}`}
              </dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Map version sent</dt>
              <dd className="font-data text-data">v{r.mapVersion}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Thermal range · °C</dt>
              <dd className="font-data text-data">{r.thermalRange ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Dispatched</dt>
              <dd className="font-data text-data">
                {siteTime(r.createdAt, timeZone)} · {r.dispatchedBy.name ?? "someone"}
              </dd>
            </div>
            <div>
              <dt className="text-label text-hf-secondary uppercase">Ended</dt>
              <dd className="font-data text-data">
                {r.missionEndedAt === null ? "—" : siteTime(r.missionEndedAt, timeZone)}
              </dd>
            </div>
          </dl>
          <section aria-label="Points of interest" className="flex flex-col gap-2">
            <h2 className="text-h2 text-hf-primary">Points of interest</h2>
            <RunProgressSection
              siteId={siteId}
              runId={runId}
              robotName={robotName}
              timeZone={timeZone}
            />
          </section>
          <section aria-label="What was sent" className="flex flex-col gap-2">
            <h2 className="text-h2 text-hf-primary">What was sent</h2>
            <DataTable
              columns={[
                { key: "stop", header: "Stop", cell: (x) => x.stop, mono: true, align: "end" },
                { key: "step", header: "Aim step", cell: (x) => x.step, mono: true, align: "end" },
                { key: "slot", header: "Slot", cell: (x) => x.slot, mono: true },
                { key: "action", header: "Action", cell: (x) => x.action, mono: true },
                {
                  key: "values",
                  header: "Settings",
                  cell: (x) => valuesText(x.values),
                  mono: true,
                },
              ]}
              rows={captures}
              getRowId={(x) => `${x.stop}-${x.step}-${x.slot}`}
              empty={{ icon: Crosshair, title: "No captures in this mission" }}
            />
          </section>
        </>
      )}
    </ShellPage>
  );
}
