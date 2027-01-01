/**
 * Dispatched runs' states from what the robot reports (F-18a design §6):
 * snapshots, mission events and the dispatch command's answers. Moves go only
 * forward. Progress (running, paused, completed, aborted) is robot telemetry,
 * written without an audit row (author decision, 2027-01-01); a failure is
 * audited (`missions.run.failed`).
 */
import {
  Activity,
  EventType,
  MissionResult,
  type Event as RobotEvent,
  type StateSnapshot,
} from "@humanagi/proto";
import { advanceRun, type CoreDb, type Query, type RunProgress } from "@humanagi/db";
import type { LiveBus } from "@humanagi/shared/live";
import type { Logger } from "@humanagi/shared";
import { finishRun, runOfCommand, type DispatchRepo, type Move, type Moved } from "./repo.js";

/** A snapshot that contradicts a run counts only this long after its command expired. */
export const COMMAND_GRACE_MS = 5_000;

export interface RunTrackerDeps {
  core: CoreDb;
  repo: DispatchRepo;
  bus: LiveBus;
  log: Logger;
  now?: () => number;
}

interface Target {
  connectionId: string;
  tenantId: string;
  robotId: string;
}

const DONE = new Set([
  MissionResult.MISSION_RESULT_DONE,
  MissionResult.MISSION_RESULT_DONE_CHARGING,
  MissionResult.MISSION_RESULT_DONE_CHARGE_FAILED,
]);

/** A mission result's end state and reason (§6). */
export function endOf(
  result: MissionResult,
): { to: "completed" | "aborted" | "failed"; reason: string | null } | undefined {
  if (DONE.has(result)) return { to: "completed", reason: null };
  if (result === MissionResult.MISSION_RESULT_CANCELLED)
    return { to: "aborted", reason: "cancelled" };
  const name = MissionResult[result];
  if (typeof name === "string" && name.startsWith("MISSION_RESULT_FAILED_")) {
    return { to: "failed", reason: name.slice("MISSION_RESULT_".length).toLowerCase() };
  }
  return undefined;
}

export class RunTracker {
  private readonly now: () => number;
  /** Each robot's observations are handled one at a time. */
  private readonly chains = new Map<string, Promise<void>>();
  /**
   * The newest snapshot waiting its turn, per robot. A snapshot is the full
   * state, so a newer one replaces a waiting one: at most one is in flight and
   * one waits, even while the database is down (snapshots arrive every 5 s).
   */
  private readonly waiting = new Map<string, { t: Target; state: StateSnapshot }>();
  /**
   * Robots with no open dispatched run. Believed until that robot's delivery is
   * written (`mayHaveRun`): a dispatched run moves only after its delivery is
   * written, and a restart starts with nothing believed. So a robot without a
   * dispatched run costs the database one read per process, even while the
   * database is down (the 2027-01-01 outage finding).
   */
  private readonly noRun = new Set<string>();
  /** Counts `mayHaveRun` per robot, so an answer read before one is not believed after it. */
  private readonly generation = new Map<string, number>();

  constructor(private readonly deps: RunTrackerDeps) {
    this.now = deps.now ?? Date.now;
  }

  private chain(key: string, fn: () => Promise<void>): void {
    const run = (this.chains.get(key) ?? Promise.resolve()).then(fn).catch((err: unknown) => {
      this.deps.log.warn({ event: "robot_link.run.observe_failed", err }, "run state not written");
    });
    this.chains.set(key, run);
    void run.then(() => {
      if (this.chains.get(key) === run) this.chains.delete(key);
    });
  }

  /** A StateSnapshot (the authority after a reconnect, R9). */
  snapshot(t: Target, state: StateSnapshot): void {
    const key = `${t.tenantId}/${t.robotId}`;
    if (this.noRun.has(key)) return;
    const queued = this.waiting.has(key);
    this.waiting.set(key, { t, state });
    if (queued) return;
    this.chain(key, async () => {
      const next = this.waiting.get(key);
      this.waiting.delete(key);
      if (next !== undefined) await this.onSnapshot(next.t, next.state);
    });
  }

  /** The robot may have an open dispatched run now (its delivery was written). */
  mayHaveRun(tenantId: string, robotId: string): void {
    const key = `${tenantId}/${robotId}`;
    this.noRun.delete(key);
    this.generation.set(key, (this.generation.get(key) ?? 0) + 1);
  }

  /** A mission event: MISSION_STARTED moves a dispatched run to running. */
  event(t: Target, event: RobotEvent): void {
    if (event.type !== EventType.EVENT_TYPE_MISSION_STARTED || event.runId === "") return;
    this.chain(`${t.tenantId}/${t.robotId}`, async () => {
      await this.advance(t, event.runId, "running");
    });
  }

  private async onSnapshot(t: Target, state: StateSnapshot): Promise<void> {
    const requestId = `robot-link:${t.connectionId}`;
    const key = `${t.tenantId}/${t.robotId}`;
    const generation = this.generation.get(key) ?? 0;
    const open = await this.deps.repo.openRun(t.tenantId, t.robotId, requestId);
    if (open === undefined) {
      // Unless a delivery was written while the database was being asked.
      if ((this.generation.get(key) ?? 0) === generation) {
        this.noRun.add(key);
      }
      return;
    }
    const idle =
      state.activity === Activity.ACTIVITY_IDLE || state.activity === Activity.ACTIVITY_CHARGING;
    if (state.runId === open.runId) {
      const end = state.missionResult === undefined ? undefined : endOf(state.missionResult);
      if (end !== undefined && idle) {
        if (end.to === "failed") {
          await this.fail(t, open.runId, end.reason ?? "failed");
        } else {
          await this.advance(t, open.runId, end.to);
        }
        return;
      }
      if (state.paused) await this.advance(t, open.runId, "paused");
      else if (!idle) await this.advance(t, open.runId, "running");
      return;
    }
    // The snapshot names another run, or none: it counts once the dispatch
    // command can no longer arrive (its time-to-live plus a grace period).
    const expired =
      open.commandExpiresAt !== null &&
      open.commandExpiresAt.getTime() + COMMAND_GRACE_MS <= this.now();
    if (!expired) return;
    if (state.runId === "" && idle) await this.fail(t, open.runId, "robot_idle");
    else if (state.runId !== "") await this.fail(t, open.runId, "robot_on_other_run");
  }

  private async advance(t: Target, runId: string, to: RunProgress): Promise<void> {
    const moved = await advanceRun(
      this.deps.core,
      t.tenantId,
      runId,
      to,
      `robot-link:${t.connectionId}`,
    );
    if (moved === undefined) return;
    // §10: the time from dispatch to each status (to `running` in particular).
    this.deps.log.info(
      {
        event: "robot_link.run.status_changed",
        run_id: runId,
        to,
        since_dispatch_ms: moved.sinceDispatchMs,
      },
      "run moved",
    );
    await this.publish(t.tenantId, moved.siteId, moved.robotId, runId);
  }

  private async fail(t: Target, runId: string, reason: string): Promise<void> {
    const failed = await this.deps.repo.failRun(
      t.tenantId,
      t.robotId,
      runId,
      reason,
      `robot-link:${t.connectionId}`,
      (q, siteId) => this.publishIn(q, t.tenantId, siteId, t.robotId, runId),
    );
    if (failed) {
      this.deps.log.info(
        { event: "robot_link.run.status_changed", run_id: runId, to: "failed", reason },
        "run failed",
      );
    }
  }

  /**
   * In a dispatch command's move (commands.ts `onMoved`): rejected and expired
   * fail its run; completed ends it by the mission result.
   */
  readonly onCommandMoved = async (q: Query, m: Move, moved: Moved): Promise<void> => {
    if (moved.verb !== "dispatch") return;
    const run = await runOfCommand(q, m.commandId);
    if (run === undefined) return;
    let changed = false;
    if (m.to === "rejected") {
      changed = await finishRun(
        q,
        run.runId,
        run.robotId,
        "failed",
        `command_rejected_${m.rejectReason ?? "unspecified"}`,
      );
    } else if (m.to === "expired") {
      changed = await finishRun(q, run.runId, run.robotId, "failed", "command_expired");
    } else if (m.to === "completed" && m.missionResult !== undefined) {
      const result =
        MissionResult[
          `MISSION_RESULT_${m.missionResult.toUpperCase()}` as keyof typeof MissionResult
        ];
      const end = typeof result === "number" ? endOf(result) : undefined;
      if (end !== undefined)
        changed = await finishRun(q, run.runId, run.robotId, end.to, end.reason);
    }
    if (changed) await this.publishIn(q, m.tenantId, run.siteId, run.robotId, run.runId);
  };

  private async publish(
    tenantId: string,
    siteId: string,
    robotId: string,
    runId: string,
  ): Promise<void> {
    await this.deps.bus.publish({
      v: 1,
      type: "site.run.changed",
      tenantId,
      siteId,
      robotId,
      missionRunId: runId,
      at: new Date(this.now()).toISOString(),
    });
  }

  private async publishIn(
    q: Query,
    tenantId: string,
    siteId: string,
    robotId: string,
    runId: string,
  ): Promise<void> {
    await this.deps.bus.publish(
      {
        v: 1,
        type: "site.run.changed",
        tenantId,
        siteId,
        robotId,
        missionRunId: runId,
        at: new Date(this.now()).toISOString(),
      },
      q,
    );
  }
}
