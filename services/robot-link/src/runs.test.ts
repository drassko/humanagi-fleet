import { describe, expect, it, vi } from "vitest";
import { Activity, EventType, MissionResult, type StateSnapshot } from "@humanagi/proto";
import type { CoreDb, Query } from "@humanagi/db";
import { createLogger } from "@humanagi/shared";
import type { DispatchRepo } from "./repo.js";

type Moved = { verb: string; correlationId: string };
import { COMMAND_GRACE_MS, endOf, NO_RUN_TTL_MS, RunTracker } from "./runs.js";

// Synthetic IDs (fixture policy: no physics involved).
const T = "00000000-0000-4000-8000-0000000000a1";
const R = "00000000-0000-4000-8000-0000000000b1";
const S = "5e000000-0000-4000-8000-000000000001";
const RUN = "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a";
const NOW = Date.parse("2027-01-01T10:00:00Z");
const TARGET = { connectionId: "conn-1", tenantId: T, robotId: R };

const log = createLogger("t");
log.level = "silent";

const advance = vi.hoisted(() => vi.fn());
vi.mock("@humanagi/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@humanagi/db")>()),
  advanceRun: advance,
}));

function setup(
  open: { status: string; commandExpiresAt: Date | null } | undefined,
  clock: { now: number } = { now: NOW },
) {
  advance.mockReset();
  advance.mockImplementation(() => Promise.resolve({ siteId: S, robotId: R }));
  const failed: string[] = [];
  const openRun = vi.fn(
    (): Promise<{ runId: string; siteId: string; status: string } | undefined> =>
      Promise.resolve(open === undefined ? undefined : { runId: RUN, siteId: S, ...open }),
  );
  const repo = {
    openRun,
    failRun: vi.fn((...args: unknown[]) => {
      failed.push(String(args[3]));
      return Promise.resolve(true);
    }),
  } as unknown as DispatchRepo;
  const tracker = new RunTracker({
    core: {} as CoreDb,
    repo,
    bus: { publish: vi.fn(() => Promise.resolve()) } as never,
    log,
    now: () => clock.now,
  });
  return { tracker, failed, repo: { openRun } };
}

const snap = (o: Partial<StateSnapshot>): StateSnapshot =>
  ({ activity: Activity.ACTIVITY_IDLE, runId: "", paused: false, ...o }) as StateSnapshot;

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("a dispatched run follows what the robot reports (F-18a §6)", () => {
  it("moves to running when a snapshot names it with a busy robot", async () => {
    const h = setup({ status: "dispatched", commandExpiresAt: null });
    h.tracker.snapshot(TARGET, snap({ runId: RUN, activity: Activity.ACTIVITY_INSPECTING }));
    await settle();
    await settle();
    expect(advance).toHaveBeenCalledWith(expect.anything(), T, RUN, "running", expect.any(String));
  });

  it("ends it by the mission result the robot reports", async () => {
    const h = setup({ status: "running", commandExpiresAt: null });
    h.tracker.snapshot(
      TARGET,
      snap({ runId: RUN, missionResult: MissionResult.MISSION_RESULT_DONE }),
    );
    await settle();
    await settle();
    expect(advance).toHaveBeenCalledWith(
      expect.anything(),
      T,
      RUN,
      "completed",
      expect.any(String),
    );
  });

  it("fails it when the robot is idle with no run after the command's time-to-live", async () => {
    const h = setup({
      status: "dispatched",
      commandExpiresAt: new Date(NOW - COMMAND_GRACE_MS - 1),
    });
    h.tracker.snapshot(TARGET, snap({}));
    await settle();
    await settle();
    expect(h.failed).toEqual(["robot_idle"]);
  });

  it("fails it when the robot reports another run after the command's time-to-live", async () => {
    const h = setup({ status: "running", commandExpiresAt: new Date(NOW - COMMAND_GRACE_MS - 1) });
    h.tracker.snapshot(
      TARGET,
      snap({
        runId: "11111111-1111-4111-8111-111111111111",
        activity: Activity.ACTIVITY_INSPECTING,
      }),
    );
    await settle();
    await settle();
    expect(h.failed).toEqual(["robot_on_other_run"]);
  });

  it("waits while the command may still arrive", async () => {
    const h = setup({ status: "dispatched", commandExpiresAt: new Date(NOW + 10_000) });
    h.tracker.snapshot(TARGET, snap({}));
    await settle();
    await settle();
    expect(h.failed).toEqual([]);
    expect(advance).not.toHaveBeenCalled();
  });

  it("moves to running on MISSION_STARTED", async () => {
    const h = setup({ status: "dispatched", commandExpiresAt: null });
    h.tracker.event(TARGET, { type: EventType.EVENT_TYPE_MISSION_STARTED, runId: RUN } as never);
    await settle();
    expect(advance).toHaveBeenCalledWith(expect.anything(), T, RUN, "running", expect.any(String));
  });
});

describe("snapshots cost the database little (F-18a, the 2027-01-01 outage finding)", () => {
  it("keeps only the newest waiting snapshot per robot", async () => {
    const h = setup(undefined);
    let release: () => void = () => undefined;
    h.repo.openRun.mockImplementationOnce(
      () =>
        new Promise<undefined>((r) => {
          release = () => r(undefined);
        }),
    );
    // One in flight (the database is slow or down), then ten more arrive.
    h.tracker.snapshot(TARGET, snap({}));
    await settle();
    for (let i = 0; i < 10; i++) h.tracker.snapshot(TARGET, snap({}));
    release();
    for (let i = 0; i < 5; i++) await settle();
    expect(h.repo.openRun).toHaveBeenCalledTimes(2);
  });

  it("does not ask again while a robot has no open run, until its delivery is written", async () => {
    const clock = { now: NOW };
    const h = setup(undefined, clock);
    h.tracker.snapshot(TARGET, snap({}));
    for (let i = 0; i < 3; i++) await settle();
    h.tracker.snapshot(TARGET, snap({}));
    for (let i = 0; i < 3; i++) await settle();
    expect(h.repo.openRun).toHaveBeenCalledTimes(1);
    h.tracker.mayHaveRun(T, R);
    h.tracker.snapshot(TARGET, snap({}));
    for (let i = 0; i < 3; i++) await settle();
    expect(h.repo.openRun).toHaveBeenCalledTimes(2);
    // And asks again once the belief expires.
    clock.now += NO_RUN_TTL_MS + 1;
    h.tracker.snapshot(TARGET, snap({}));
    for (let i = 0; i < 3; i++) await settle();
    expect(h.repo.openRun).toHaveBeenCalledTimes(3);
  });

  it("does not believe an answer read before a delivery was written", async () => {
    const h = setup(undefined);
    let release: () => void = () => undefined;
    h.repo.openRun.mockImplementationOnce(
      () =>
        new Promise<undefined>((r) => {
          release = () => r(undefined);
        }),
    );
    h.tracker.snapshot(TARGET, snap({}));
    await settle();
    h.tracker.mayHaveRun(T, R);
    release();
    for (let i = 0; i < 3; i++) await settle();
    h.tracker.snapshot(TARGET, snap({}));
    for (let i = 0; i < 3; i++) await settle();
    expect(h.repo.openRun).toHaveBeenCalledTimes(2);
  });
});

describe("a dispatch command's answer moves its run", () => {
  const audit = vi.fn();
  const q = (runRow: unknown[], moved: unknown[]) =>
    ({
      query: vi.fn((sql: string) =>
        Promise.resolve(sql.includes("FROM app.deliveries") ? runRow : moved),
      ),
      audit,
    }) as unknown as Query;

  it("fails the run when the robot rejects the command", async () => {
    const h = setup(undefined);
    const tx = q([{ run_id: RUN, site_id: S, robot_id: R }], [{ site_id: S }]);
    const onMoved = h.tracker.onCommandMoved;
    await onMoved(
      tx,
      {
        tenantId: T,
        robotId: R,
        commandId: "c1",
        to: "rejected",
        rejectReason: "busy",
        requestId: "x",
      },
      { verb: "dispatch", correlationId: "x" } satisfies Moved,
    );
    const audited = audit.mock.calls[0]?.[0] as
      { action: string; details: { reason: string } } | undefined;
    expect(audited?.action).toBe("missions.run.failed");
    expect(audited?.details.reason).toBe("command_rejected_busy");
  });

  it("maps mission results to end states", () => {
    expect(endOf(MissionResult.MISSION_RESULT_DONE_CHARGING)).toEqual({
      to: "completed",
      reason: null,
    });
    expect(endOf(MissionResult.MISSION_RESULT_CANCELLED)).toEqual({
      to: "aborted",
      reason: "cancelled",
    });
    expect(endOf(MissionResult.MISSION_RESULT_FAILED_RELOCATE)).toEqual({
      to: "failed",
      reason: "failed_relocate",
    });
  });
});
