/**
 * POI progress for a dispatched run (F-18b §4, ADR-0063): one pure fold from a
 * run's facts (its stops, captures, manifest skips and how it ended) to each
 * stop's displayed state. Nothing here is stored; the API runs it on read and
 * the console uses its types. No clock and no I/O, so the same facts always
 * give the same result. Browser-safe: it imports no `node:` module (the
 * `./missions` entry is server-only, this one is `./missions/progress`).
 */
import { parsePoiRef, resolvePoiRef } from "../manifest/poi-ref.js";

export type MissionStatus =
  "dispatched" | "running" | "paused" | "completed" | "aborted" | "failed";
export type DataStatus = "awaiting_files" | "all_accounted_for" | "abandoned";
export type AgentKind = "v1_agent" | "shim" | "simulator";

export interface ProgressStop {
  poiId: string;
  nodeId: number;
  /** Null when the POI is missing from the run's map version. */
  poiName: string | null;
}

export interface ProgressCapture {
  id: string;
  poiRef: string | null;
  slot: string;
  state: "listed" | "verified" | "lost";
  lostReason: string | null;
}

export interface ProgressSkip {
  skipId: string;
  poiRef: string | null;
  slot: string | null;
  reason: string;
}

/** Everything the fold reads for one dispatched run (F-18b §2). */
export interface ProgressFacts {
  runId: string;
  stops: readonly ProgressStop[];
  /** The Map's `robot_graph_id`, for `node:<graph id>:<n>` references. */
  mapGraphId: string | null;
  captures: readonly ProgressCapture[];
  skips: readonly ProgressSkip[];
  missionStatus: MissionStatus;
  missionReason: string | null;
  dataStatus: DataStatus;
  agentKind: AgentKind | null;
  /** ISO time, or null while the run is open. */
  missionEndedAt: string | null;
  /** Whether any manifest was accepted for the run. */
  manifestAccepted: boolean;
  /** ISO time of the last accepted manifest, or null. */
  lastManifestAt: string | null;
  /** ISO time the facts were read at. */
  computedAt: string;
}

export type StopState =
  | "pending"
  | "captured"
  | "uploaded"
  | "lost"
  | "skipped"
  | "not_started"
  | "not_captured"
  | "progress_unknown"
  | "on_robot";

/** A reason and its parameters; the console turns it into words (F-18b §4). */
export type Reason =
  | { code: "uploading"; params: { verified: number; total: number } }
  | { code: "will_not_arrive"; params: { listed: number } }
  | { code: "awaiting_analysis"; params: Record<string, never> }
  | { code: "captures_lost"; params: { count: number } }
  | { code: "skipped"; params: { reason: string; more: number } }
  | { code: "run_never_started"; params: { missionReason: string | null } }
  | { code: "uploads_not_supported"; params: Record<string, never> }
  | { code: "uploads_ended"; params: { missionReason: string | null } }
  | { code: "end_unobserved"; params: { missionReason: string | null } }
  | {
      code: "run_ended";
      params: { missionStatus: "aborted" | "failed"; missionReason: string | null };
    }
  | { code: "completed_without_record"; params: Record<string, never> }
  | { code: "tasks_skipped"; params: { count: number } };

export type ReasonCode = Reason["code"];

export interface StopRow {
  /** 1-based, in route order. */
  stop: number;
  poiId: string;
  poiName: string | null;
  nodeId: number;
  state: StopState;
  reason: Reason | null;
  /** Further reasons shown after the main one (lost captures beside others, skipped tasks). */
  extra: Reason[];
  captures: { listed: number; verified: number; lost: number };
  lost: { captureId: string; reason: string }[];
  skips: { slot: string | null; reason: string }[];
}

export interface RunProgress {
  runId: string;
  computedAt: string;
  /** Stops with an outcome: not `pending`, not `on_robot`. */
  counted: number;
  /** The number of stops. */
  total: number;
  rows: StopRow[];
  /** References that match no stop of the run's route: never dropped (rule 9). */
  unmatched: { kind: "capture" | "skip"; ref: string | null }[];
  /** While rule 8 holds: the later of the run's end and its last accepted manifest. */
  waitingSince: string | null;
}

/** `mission_reason` values of a run that never started (rule 6). */
export const NEVER_STARTED_REASONS = ["delivery_expired", "command_expired"] as const;
const NEVER_STARTED_PREFIXES = ["delivery_rejected_", "command_rejected_"] as const;
/** `mission_reason` values of a run robot-link ended without the robot reporting how (rule 10). */
export const UNOBSERVED_END_REASONS = ["robot_idle", "robot_on_other_run"] as const;

const ENDED: ReadonlySet<MissionStatus> = new Set(["completed", "aborted", "failed"]);
const UNCOUNTED: ReadonlySet<StopState> = new Set(["pending", "on_robot"]);
const NONE: Record<string, never> = {};

function neverStarted(reason: string | null): boolean {
  if (reason === null) return false;
  return (
    (NEVER_STARTED_REASONS as readonly string[]).includes(reason) ||
    NEVER_STARTED_PREFIXES.some((p) => reason.startsWith(p))
  );
}

const byString =
  <T>(key: (x: T) => string | null) =>
  (a: T, b: T): number => {
    const x = key(a) ?? "";
    const y = key(b) ?? "";
    return x < y ? -1 : x > y ? 1 : 0;
  };

/** The later of two ISO times, either possibly null. */
function later(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a >= b ? a : b;
}

/** The fold (F-18b §4): one row per stop, in stop order, and the run summary. */
export function foldRunProgress(facts: ProgressFacts): RunProgress {
  const refStops = facts.stops.map((s) => ({ poiId: s.poiId, nodeId: s.nodeId }));
  const capturesAt = facts.stops.map((): ProgressCapture[] => []);
  const skipsAt = facts.stops.map((): ProgressSkip[] => []);
  const unmatched: RunProgress["unmatched"] = [];

  for (const c of [...facts.captures].sort(byString((x) => x.id))) {
    const i = resolvePoiRef(parsePoiRef(c.poiRef), refStops, facts.mapGraphId);
    if (i < 0) unmatched.push({ kind: "capture", ref: c.poiRef });
    else capturesAt[i]?.push(c);
  }
  for (const k of [...facts.skips].sort(byString((x) => x.skipId))) {
    const i = resolvePoiRef(parsePoiRef(k.poiRef), refStops, facts.mapGraphId);
    if (i < 0) unmatched.push({ kind: "skip", ref: k.poiRef });
    else skipsAt[i]?.push(k);
  }
  unmatched.sort((a, b) =>
    a.kind !== b.kind
      ? a.kind < b.kind
        ? -1
        : 1
      : byString<{ ref: string | null }>((x) => x.ref)(a, b),
  );

  const ended = ENDED.has(facts.missionStatus);
  const rows = facts.stops.map((stop, i): StopRow => {
    const captures = capturesAt[i] ?? [];
    const skips = skipsAt[i] ?? [];
    const listed = captures.filter((c) => c.state === "listed").length;
    const verified = captures.filter((c) => c.state === "verified").length;
    const lost = captures.filter((c) => c.state === "lost");
    const { state, reason } = decide(facts, ended, {
      captures: captures.length,
      listed,
      verified,
      lost: lost.length,
      skips,
    });
    const extra: Reason[] = [];
    if (lost.length > 0 && state !== "lost") {
      extra.push({ code: "captures_lost", params: { count: lost.length } });
    }
    if (skips.length > 0 && state !== "skipped") {
      extra.push({ code: "tasks_skipped", params: { count: skips.length } });
    }
    return {
      stop: i + 1,
      poiId: stop.poiId,
      poiName: stop.poiName,
      nodeId: stop.nodeId,
      state,
      reason,
      extra,
      captures: { listed, verified, lost: lost.length },
      lost: lost.map((c) => ({ captureId: c.id, reason: c.lostReason ?? "" })),
      skips: skips.map((k) => ({ slot: k.slot, reason: k.reason })),
    };
  });

  const waiting =
    ended && facts.dataStatus === "awaiting_files" && rows.some((r) => r.state === "pending");
  return {
    runId: facts.runId,
    computedAt: facts.computedAt,
    counted: rows.filter((r) => !UNCOUNTED.has(r.state)).length,
    total: rows.length,
    rows,
    unmatched,
    waitingSince: waiting ? later(facts.missionEndedAt, facts.lastManifestAt) : null,
  };
}

interface StopEvidence {
  captures: number;
  listed: number;
  verified: number;
  lost: number;
  skips: readonly ProgressSkip[];
}

/** The twelve rules of F-18b §4, in order; the first that applies wins. */
function decide(
  f: ProgressFacts,
  ended: boolean,
  e: StopEvidence,
): { state: StopState; reason: Reason | null } {
  const kept = e.captures - e.lost;
  // 1–2: some capture not lost.
  if (kept > 0 && e.listed > 0) {
    return f.dataStatus === "abandoned"
      ? { state: "captured", reason: { code: "will_not_arrive", params: { listed: e.listed } } }
      : {
          state: "captured",
          reason: { code: "uploading", params: { verified: e.verified, total: kept } },
        };
  }
  if (kept > 0) return { state: "uploaded", reason: { code: "awaiting_analysis", params: NONE } };
  // 3: every capture lost.
  if (e.captures > 0)
    return { state: "lost", reason: { code: "captures_lost", params: { count: e.lost } } };
  // 4: a robot skip.
  const first = e.skips[0];
  if (first !== undefined) {
    return {
      state: "skipped",
      reason: { code: "skipped", params: { reason: first.reason, more: e.skips.length - 1 } },
    };
  }
  // 5: the run has not ended.
  if (!ended) return { state: "pending", reason: null };
  // 6: it never started.
  if (neverStarted(f.missionReason)) {
    return {
      state: "not_started",
      reason: { code: "run_never_started", params: { missionReason: f.missionReason } },
    };
  }
  // 7: a shim run that sent no manifest (uploads come with F-34).
  if (f.agentKind === "shim" && !f.manifestAccepted) {
    return { state: "on_robot", reason: { code: "uploads_not_supported", params: NONE } };
  }
  // 8: files still owed.
  if (f.dataStatus === "awaiting_files") return { state: "pending", reason: null };
  // 9: uploads ended for good.
  if (f.dataStatus === "abandoned") {
    return {
      state: "progress_unknown",
      reason: { code: "uploads_ended", params: { missionReason: f.missionReason } },
    };
  }
  // 10–12: every file accounted for, and nothing for this stop.
  if (
    f.missionReason !== null &&
    (UNOBSERVED_END_REASONS as readonly string[]).includes(f.missionReason)
  ) {
    return {
      state: "progress_unknown",
      reason: { code: "end_unobserved", params: { missionReason: f.missionReason } },
    };
  }
  if (f.missionStatus === "aborted" || f.missionStatus === "failed") {
    return {
      state: "not_captured",
      reason: {
        code: "run_ended",
        params: { missionStatus: f.missionStatus, missionReason: f.missionReason },
      },
    };
  }
  return { state: "progress_unknown", reason: { code: "completed_without_record", params: NONE } };
}
