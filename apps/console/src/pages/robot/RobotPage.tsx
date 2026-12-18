/**
 * Screen 02, the robot dashboard (F-10, Technical Plan §8). The page reads the
 * robot's fleet row (which gives its site), then the state read. Live events
 * refresh both. The command bar comes with build phase 5. Panels whose data
 * belongs to later items show their empty states (§9).
 */
import { EmptyState, ProgressBar, StatusChip, Tabs, Telemetry } from "@humanagi/design-system";
import { Link, useParams } from "@tanstack/react-router";
import { Camera, Cpu, Map as MapIcon, MapPin, OctagonAlert } from "lucide-react";
import type { ReactNode } from "react";
import { useWatchSites } from "../../shell/LiveProvider";
import { PageHeading } from "../../shell/states/PageHeading";
import { ShellPage } from "../../shell/states/states";
import { useFleetRobot } from "../fleet/fleet-api";
import { useNow } from "../fleet/use-now";
import { clockTime, errorReasonText, roleText, viewOf } from "../fleet/view";
import { useRobotState, type RobotState } from "./robot-api";

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-hf-subtle bg-hf-surface p-4">
      <h2 className="text-h2">{title}</h2>
      {children}
    </section>
  );
}

function CurrentMission({ state }: { state: RobotState }) {
  if (state.runId === null)
    return <p className="text-body text-hf-secondary">No mission running</p>;
  const mission = state.missionName ?? (state.manualRun ? "Manual run" : "Mission");
  const kind = state.manualRun ? "Manual run" : "Dispatched";
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body">
        {mission} <span className="text-hf-muted">· {kind}</span>
      </p>
      {state.progress !== null ? (
        <ProgressBar
          value={state.progress.reached}
          max={state.progress.total}
          label={`Waypoint ${state.progress.reached} of ${state.progress.total}`}
        />
      ) : null}
    </div>
  );
}

/** The latched error: its reason first, the robot's own message after (Technical Plan §6). */
function ErrorPanel({ state, robotName }: { state: RobotState; robotName: string }) {
  const stop = state.latestCommands.stopRequest;
  return (
    <Panel title="Error">
      <div className="flex items-start gap-2">
        <span className="text-hf-secondary">
          <OctagonAlert size={16} strokeWidth={1.75} aria-hidden="true" />
        </span>
        <div className="flex flex-col gap-1">
          <p className="text-body-strong">
            {errorReasonText(state.errorReason)}
            {state.errorSince !== null ? ` · ${clockTime(state.errorSince)}` : ""}
          </p>
          {state.errorMessage !== null ? (
            <p className="text-small text-hf-secondary">
              {state.errorMessage} <span className="text-hf-muted">· reported by the robot</span>
            </p>
          ) : null}
          {state.errorReason === "stop_request" && stop !== null ? (
            <p className="text-small text-hf-secondary">
              Stopped by {stop.issuedBy ?? "a former member"} at {clockTime(stop.issuedAt)}
            </p>
          ) : null}
          <p className="text-small text-hf-secondary">
            {robotName} holds this error until someone confirms the area is safe and resets it.
          </p>
        </div>
      </div>
    </Panel>
  );
}

export function RobotPage() {
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const robotId = params["robotId"] ?? "";
  const row = useFleetRobot(robotId);
  const siteId = row.data?.robot.siteId;
  const state = useRobotState(siteId, robotId);
  useWatchSites(siteId === undefined ? [] : [siteId]);
  const now = useNow();

  if (row.data === null || (row.error !== null && row.data === undefined)) {
    return (
      <ShellPage title="Robot not found">
        <p className="text-body">
          This robot does not exist, was retired, or is not on a site you can view.
        </p>
        <Link to="/fleet" className="text-hf-accent">
          Back to the fleet
        </Link>
      </ShellPage>
    );
  }
  if (row.data === undefined) return null;

  const view = viewOf(row.data, now);
  const r = view.robot;
  const s = state.data;
  return (
    <div className="flex flex-col gap-6">
      <Link to="/fleet" className="text-small text-hf-accent">
        Fleet
      </Link>
      <div className="flex flex-wrap items-start gap-4">
        <div className="flex flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <PageHeading>{r.name}</PageHeading>
            <StatusChip
              status={view.status}
              {...(view.lastSeen !== undefined ? { lastSeen: view.lastSeen } : {})}
            />
          </div>
          <span className="text-small text-hf-muted">
            {r.model.name} · {roleText(r.role)}
          </span>
          <Telemetry
            batteryPercent={r.batteryPercent}
            {...(r.charging !== null ? { charging: r.charging } : {})}
            signalPercent={r.link.signalPercent}
            offline={!view.online}
          >
            {view.updated}
          </Telemetry>
        </div>
      </div>

      <Tabs
        items={[{ id: "overview", label: "Overview" }]}
        value="overview"
        onValueChange={() => undefined}
      />

      <div className="grid grid-cols-[repeat(auto-fit,minmax(20rem,1fr))] gap-4">
        <Panel title="Current mission">
          {s === undefined ? null : <CurrentMission state={s} />}
        </Panel>
        {s !== undefined && s.errorId !== null ? <ErrorPanel state={s} robotName={r.name} /> : null}
        <Panel title="Map">
          <EmptyState
            icon={MapIcon}
            title="No map yet"
            description="The live map arrives with the site's map."
          />
        </Panel>
        <Panel title="Points of interest">
          <EmptyState icon={MapPin} title="No points of interest yet." />
        </Panel>
        <Panel title="Latest capture">
          <EmptyState icon={Camera} title="No captures yet." />
        </Panel>
        <Panel title="POIs waiting for analysis">
          <EmptyState icon={Camera} title="No captures yet." />
        </Panel>
        <Panel title="Sensor platform">
          <EmptyState icon={Cpu} title="No sensors registered for this robot yet." />
        </Panel>
      </div>
    </div>
  );
}
