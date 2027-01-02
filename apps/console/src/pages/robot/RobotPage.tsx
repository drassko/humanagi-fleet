/**
 * Screen 02, the robot dashboard (F-10, Technical Plan §8). The page reads the
 * robot's fleet row (which gives its site), then the state read. Live events
 * refresh both. The command bar (§5) shows for holders of robots.command at
 * the robot's site; Reset opens its confirmation in the error panel (§6).
 * Panels whose data belongs to later items show their empty states (§9); F-11
 * fills the sensor platform panel; F-14a the map panel.
 */
import {
  Button,
  EmptyState,
  Notice,
  ProgressBar,
  StatusChip,
  Tabs,
  Telemetry,
} from "@humanagi/design-system";
import { Link, useParams } from "@tanstack/react-router";
import { canAtSite } from "@humanagi/shared/access";
import { Camera, OctagonAlert } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useLiveStatus, useWatchSites } from "../../shell/LiveProvider";
import { useMe } from "../../shell/registry";
import { PageHeading } from "../../shell/states/PageHeading";
import { ShellPage } from "../../shell/states/states";
import { useFleetRobot } from "../fleet/fleet-api";
import { useNow } from "../fleet/use-now";
import { clockTime, errorReasonText, progressText, roleText, viewOf } from "../fleet/view";
import { commandBar, stopEffectLine, type GateInput } from "./command-bar";
import { CommandBar, NewStopDialog, useSendCommand, type CommandSender } from "./CommandBar";
import { ResetConfirmation } from "./ResetConfirmation";
import { useRobotState, type RobotState } from "./robot-api";
import { CapturePanel } from "./CapturePanel";
import { RobotMapPanel } from "./RobotMapPanel";
import { SensorKitPanel } from "./SensorKitPanel";
import { RobotRunPanel } from "../runs/RobotRunPanel";

/** "Waypoint 4 of 9" or "Step 12 of 60" (F-18b §7). */
const progressLabel = (p: Parameters<typeof progressText>[0]): string => {
  const t = progressText(p);
  return t.charAt(0).toUpperCase() + t.slice(1);
};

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
          label={progressLabel(state.progress)}
        />
      ) : null}
    </div>
  );
}

/** The latched error: its reason first, the robot's own message after (Technical Plan §6). */
function ErrorPanel({
  state,
  robotName,
  confirmation,
}: {
  state: RobotState;
  robotName: string;
  /** The reset confirmation, once Reset was pressed. */
  confirmation: ReactNode;
}) {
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
      {confirmation}
    </Panel>
  );
}

export function RobotPage() {
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const robotId = params["robotId"] ?? "";
  // Re-read every 20 s: no fleet query here keeps the robot's lease fresh (Technical Plan §4).
  const row = useFleetRobot(robotId, { reread: true });
  const siteId = row.data?.robot.siteId;
  const state = useRobotState(siteId, robotId);
  useWatchSites(siteId === undefined ? [] : [siteId]);
  const me = useMe();
  const live = useLiveStatus();
  const sender: CommandSender = useSendCommand(siteId ?? "", robotId);
  const [resetOpen, setResetOpen] = useState(false);
  const [newStop, setNewStop] = useState(false);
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
  const gate: GateInput = {
    siteId: r.siteId,
    supportedCommands: r.supportedCommands,
    allowedCommands: r.allowedCommands,
    online: view.online,
    activity: r.activity,
    runId: r.runId,
    errorId: r.errorId,
  };
  const verbs = commandBar(me.tenant?.grants ?? [], gate);
  const sendStop = () =>
    void sender.send("stop_request", gate, { stopRequest: { reason: "Operator request" } });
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
        {/* The command bar beside the title, as on screen 02; it wraps below on narrow screens. */}
        {verbs !== null ? (
          <CommandBar
            verbs={verbs}
            robotName={r.name}
            state={s}
            gate={gate}
            online={view.online}
            stopEffect={stopEffectLine(r.name, r.supportedCommands)}
            sender={sender}
            onReset={() => setResetOpen(true)}
          />
        ) : null}
      </div>

      {live === "paused" ? (
        <Notice tone="info" title="Live updates paused">
          {r.name}&apos;s status still refreshes every 20 s; live updates resume on their own.
        </Notice>
      ) : null}
      {verbs !== null && view.stopPrompt ? (
        <Notice tone="info" title={`${r.name} is back online and still running`}>
          <span className="flex flex-col gap-2">
            Its stop request was not confirmed, so it may not have stopped.
            <span>
              <Button size="sm" onClick={() => setNewStop(true)}>
                Send a new stop
              </Button>
            </span>
          </span>
        </Notice>
      ) : null}
      <NewStopDialog
        open={newStop}
        onOpenChange={setNewStop}
        robotName={r.name}
        onConfirm={() => {
          setNewStop(false);
          sendStop();
        }}
      />

      <Tabs
        items={[{ id: "overview", label: "Overview" }]}
        value="overview"
        onValueChange={() => undefined}
      />

      <div className="grid grid-cols-[repeat(auto-fit,minmax(20rem,1fr))] gap-4">
        <Panel title="Current mission">
          {s === undefined ? null : <CurrentMission state={s} />}
        </Panel>
        {s !== undefined && s.errorId !== null ? (
          <ErrorPanel
            state={s}
            robotName={r.name}
            confirmation={
              verbs !== null && resetOpen ? (
                <ResetConfirmation
                  robotName={r.name}
                  errorId={s.errorId}
                  connectedAt={r.connectedAt}
                  online={view.online}
                  sender={sender}
                  runId={r.runId}
                />
              ) : null
            }
          />
        ) : null}
        <Panel title="Map">
          <RobotMapPanel
            siteId={r.siteId}
            robot={{
              id: r.id,
              name: r.name,
              status: view.status,
              offline: !view.online,
              error: r.errorId !== null,
            }}
            lastSeenAt={r.lastSeenAt === null ? null : Date.parse(r.lastSeenAt) - row.data.offsetMs}
            now={now}
          />
        </Panel>
        <Panel title="Points of interest">
          <RobotRunPanel siteId={r.siteId} robotId={r.id} robotName={r.name} />
        </Panel>
        <Panel title="Latest capture">
          <CapturePanel siteId={r.siteId} robotId={r.id} />
        </Panel>
        <Panel title="POIs waiting for analysis">
          <EmptyState icon={Camera} title="No captures yet." />
        </Panel>
        <Panel title="Sensor platform">
          <SensorKitPanel
            siteId={r.siteId}
            robotId={r.id}
            robotName={r.name}
            robotModel={r.model.code}
            canManage={canAtSite(me.tenant?.grants ?? [], "robots.manage", r.siteId)}
          />
        </Panel>
      </div>
    </div>
  );
}
