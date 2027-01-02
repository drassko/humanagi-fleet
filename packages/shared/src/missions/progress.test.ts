import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  foldRunProgress,
  type ProgressCapture,
  type ProgressFacts,
  type ProgressSkip,
  type StopRow,
} from "./progress.js";

// Synthetic runs (CLAUDE.md §5.2): made-up IDs and references, no physical data.
const A = "3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90";
const B = "11111111-2222-4333-8444-555555555555";
const GRAPH = "9b1c2d3e-0000-4000-8000-000000000001";

function facts(over: Partial<ProgressFacts> = {}): ProgressFacts {
  return {
    runId: "run-1",
    stops: [
      { poiId: A, nodeId: 7, poiName: "Pump P-1" },
      { poiId: B, nodeId: 12, poiName: "Valve V-2" },
    ],
    mapGraphId: GRAPH,
    captures: [],
    skips: [],
    missionStatus: "running",
    missionReason: null,
    dataStatus: "awaiting_files",
    agentKind: "simulator",
    missionEndedAt: null,
    manifestAccepted: false,
    lastManifestAt: null,
    computedAt: "2027-01-02T10:00:00.000Z",
    ...over,
  };
}

const cap = (
  id: string,
  poiRef: string | null,
  state: ProgressCapture["state"] = "listed",
): ProgressCapture => ({
  id,
  poiRef,
  slot: "visual",
  state,
  lostReason: state === "lost" ? "disk full" : null,
});
const skip = (skipId: string, poiRef: string | null, reason = "path blocked"): ProgressSkip => ({
  skipId,
  poiRef,
  slot: "visual",
  reason,
});

const row = (f: ProgressFacts, i = 0): StopRow => {
  const r = foldRunProgress(f).rows[i];
  if (r === undefined) throw new Error("no row");
  return r;
};

const ENDED = { missionEndedAt: "2027-01-02T09:00:00.000Z" };

describe("foldRunProgress: the truth table (F-18b §4)", () => {
  it("rule 1: some capture still listed is Captured, uploading n of m", () => {
    const r = row(facts({ captures: [cap("c1", "node:7", "verified"), cap("c2", "node:7")] }));
    expect(r.state).toBe("captured");
    expect(r.reason).toEqual({ code: "uploading", params: { verified: 1, total: 2 } });
  });

  it("rule 1 on an abandoned run: listed captures will not arrive", () => {
    const r = row(
      facts({
        ...ENDED,
        missionStatus: "failed",
        missionReason: "robot_retired",
        dataStatus: "abandoned",
        captures: [cap("c1", "node:7")],
      }),
    );
    expect(r.state).toBe("captured");
    expect(r.reason).toEqual({ code: "will_not_arrive", params: { listed: 1 } });
  });

  it("rule 2: every kept capture verified is Uploaded", () => {
    const r = row(facts({ captures: [cap("c1", `poi:${A}`, "verified")] }));
    expect(r.state).toBe("uploaded");
    expect(r.reason?.code).toBe("awaiting_analysis");
  });

  it("rule 3: every capture lost is Captures lost", () => {
    const r = row(facts({ captures: [cap("c1", "node:7", "lost")] }));
    expect(r.state).toBe("lost");
    expect(r.reason).toEqual({ code: "captures_lost", params: { count: 1 } });
    expect(r.lost).toEqual([{ captureId: "c1", reason: "disk full" }]);
  });

  it("rule 4: a robot skip, first by skip ID, with the count of the others", () => {
    const r = row(
      facts({ skips: [skip("s2", "node:7", "second"), skip("s1", "node:7", "blocked")] }),
    );
    expect(r.state).toBe("skipped");
    expect(r.reason).toEqual({ code: "skipped", params: { reason: "blocked", more: 1 } });
  });

  it("rule 5: a run not ended leaves a stop with no evidence Pending", () => {
    for (const missionStatus of ["dispatched", "running", "paused"] as const) {
      expect(row(facts({ missionStatus })).state).toBe("pending");
    }
  });

  it.each([
    "delivery_expired",
    "delivery_rejected_bad_signature",
    "command_expired",
    "command_rejected_busy",
  ])("rule 6: %s is Not started, without waiting for the F-12 gate", (missionReason) => {
    const r = row(facts({ ...ENDED, missionStatus: "failed", missionReason }));
    expect(r.state).toBe("not_started");
    expect(r.reason).toEqual({ code: "run_never_started", params: { missionReason } });
  });

  it("rule 7: an ended shim run with no manifest is On robot", () => {
    const r = row(facts({ ...ENDED, missionStatus: "completed", agentKind: "shim" }));
    expect(r.state).toBe("on_robot");
    expect(r.reason?.code).toBe("uploads_not_supported");
  });

  it("rule 7 does not hold once the shim sent a manifest: rule 8 waits", () => {
    const r = row(
      facts({ ...ENDED, missionStatus: "completed", agentKind: "shim", manifestAccepted: true }),
    );
    expect(r.state).toBe("pending");
  });

  it("rule 8: an ended run still owed files is Pending, with the time since", () => {
    const p = foldRunProgress(
      facts({ ...ENDED, missionStatus: "completed", lastManifestAt: "2027-01-02T09:30:00.000Z" }),
    );
    expect(p.rows.map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(p.waitingSince).toBe("2027-01-02T09:30:00.000Z");
  });

  it("rule 9: an abandoned run with nothing for the stop is Progress unknown", () => {
    const r = row(
      facts({
        ...ENDED,
        missionStatus: "failed",
        missionReason: "robot_retired",
        dataStatus: "abandoned",
      }),
    );
    expect(r.state).toBe("progress_unknown");
    expect(r.reason).toEqual({ code: "uploads_ended", params: { missionReason: "robot_retired" } });
  });

  it.each(["robot_idle", "robot_on_other_run"])(
    "rule 10: %s (stored as failed) is Progress unknown, before rule 11",
    (missionReason) => {
      const r = row(
        facts({
          ...ENDED,
          missionStatus: "failed",
          missionReason,
          dataStatus: "all_accounted_for",
        }),
      );
      expect(r.state).toBe("progress_unknown");
      expect(r.reason?.code).toBe("end_unobserved");
    },
  );

  it("rule 11: an aborted or failed run with every file accounted for is Not captured", () => {
    const r = row(
      facts({
        ...ENDED,
        missionStatus: "aborted",
        missionReason: "cancelled",
        dataStatus: "all_accounted_for",
      }),
    );
    expect(r.state).toBe("not_captured");
    expect(r.reason).toEqual({
      code: "run_ended",
      params: { missionStatus: "aborted", missionReason: "cancelled" },
    });
  });

  it("rule 12: a completed run with nothing recorded here is Progress unknown", () => {
    const r = row(facts({ ...ENDED, missionStatus: "completed", dataStatus: "all_accounted_for" }));
    expect(r.state).toBe("progress_unknown");
    expect(r.reason?.code).toBe("completed_without_record");
  });
});

describe("foldRunProgress: precedence and additions", () => {
  it("a late capture beats Not captured", () => {
    const base = {
      ...ENDED,
      missionStatus: "aborted" as const,
      dataStatus: "all_accounted_for" as const,
    };
    expect(row(facts(base)).state).toBe("not_captured");
    expect(row(facts({ ...base, captures: [cap("c1", "node:7", "verified")] })).state).toBe(
      "uploaded",
    );
  });

  it("a shim run with a capture shows the capture, not On robot", () => {
    const r = row(
      facts({
        ...ENDED,
        missionStatus: "completed",
        agentKind: "shim",
        captures: [cap("c1", "node:7")],
      }),
    );
    expect(r.state).toBe("captured");
  });

  it("a skip beside a capture is an extra reason, never Skipped", () => {
    const r = row(
      facts({ captures: [cap("c1", "node:7", "verified")], skips: [skip("s1", "node:7")] }),
    );
    expect(r.state).toBe("uploaded");
    expect(r.extra).toEqual([{ code: "tasks_skipped", params: { count: 1 } }]);
  });

  it("lost captures beside kept ones are an extra reason", () => {
    const r = row(
      facts({ captures: [cap("c1", "node:7", "verified"), cap("c2", "node:7", "lost")] }),
    );
    expect(r.state).toBe("uploaded");
    expect(r.extra).toEqual([{ code: "captures_lost", params: { count: 1 } }]);
  });
});

describe("foldRunProgress: matching and the summary", () => {
  it("lists references that match no stop, captures and skips, never dropping them", () => {
    const p = foldRunProgress(
      facts({
        captures: [cap("c1", "Pump P-101"), cap("c2", "node:other:7"), cap("c3", null)],
        skips: [skip("s1", "node:99")],
      }),
    );
    expect(p.unmatched).toEqual([
      { kind: "capture", ref: null },
      { kind: "capture", ref: "Pump P-101" },
      { kind: "capture", ref: "node:other:7" },
      { kind: "skip", ref: "node:99" },
    ]);
    expect(p.rows.every((r) => r.state === "pending")).toBe(true);
  });

  it("counts stops with an outcome: Pending and On robot do not count", () => {
    const p = foldRunProgress(facts({ captures: [cap("c1", "node:12", "verified")] }));
    expect(p.counted).toBe(1);
    expect(p.total).toBe(2);
    const shim = foldRunProgress(
      facts({ ...ENDED, missionStatus: "completed", agentKind: "shim" }),
    );
    expect(shim.counted).toBe(0);
  });

  it("gives the same result whatever order the facts arrive in (seeded shuffle, 200 runs)", () => {
    const captures = Array.from({ length: 12 }, (_, i) =>
      cap(
        `c${String(i).padStart(2, "0")}`,
        i % 3 === 0 ? "node:12" : i % 3 === 1 ? "node:7" : "x",
        i % 4 === 0 ? "verified" : i % 5 === 0 ? "lost" : "listed",
      ),
    );
    const skips = Array.from({ length: 6 }, (_, i) =>
      skip(`s${i}`, i % 2 ? "node:7" : "node:5", `reason ${i}`),
    );
    const base = foldRunProgress(facts({ captures, skips }));
    let seed = 42;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const shuffle = <T>(xs: readonly T[]): T[] => {
      const a = [...xs];
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [a[i], a[j]] = [a[j] as T, a[i] as T];
      }
      return a;
    };
    for (let n = 0; n < 200; n++) {
      expect(
        foldRunProgress(facts({ captures: shuffle(captures), skips: shuffle(skips) })),
      ).toEqual(base);
    }
  });
});

describe("foldRunProgress on a real legacy mission (site A)", () => {
  type Step = {
    action: string;
    target_node_id?: number;
    sensors?: { sensor: string; action?: string }[];
  };
  const mission = JSON.parse(
    readFileSync(new URL("../../fixtures/maps/site-a/mission.json", import.meta.url), "utf8"),
  ) as { mission_steps: Step[] };
  const isSession = (s: { sensor: string; action?: string }): boolean =>
    s.sensor === "luxonis_camera" && (s.action === "start" || s.action === "stop");
  const capturing = (s: Step): boolean =>
    (s.sensors ?? []).some(
      (e) => e.sensor !== "body_tilt" && e.sensor !== "gimbal" && !isSession(e),
    );

  it("tags each stop measure with the node of the navigate before it, and each resolves to its stop", () => {
    // Stops: every navigate target followed by a capturing measure; one POI each.
    const stops: { poiId: string; nodeId: number; poiName: string }[] = [];
    const captures: ProgressCapture[] = [];
    let node: number | null = null;
    mission.mission_steps.forEach((step, i) => {
      if (step.action === "navigate") node = step.target_node_id ?? null;
      if (step.action === "measure" && capturing(step) && node !== null) {
        if (!stops.some((s) => s.nodeId === node)) {
          stops.push({
            poiId: `00000000-0000-4000-8000-${String(stops.length).padStart(12, "0")}`,
            nodeId: node,
            poiName: `asset-${stops.length}`,
          });
        }
        captures.push(cap(`c${String(i).padStart(4, "0")}`, `node:${GRAPH}:${node}`, "verified"));
      }
    });
    expect(stops.length).toBeGreaterThan(1);
    const p = foldRunProgress(facts({ stops, captures }));
    expect(p.unmatched).toEqual([]);
    expect(p.rows.every((r) => r.state === "uploaded")).toBe(true);
  });
});
