/**
 * The console's model of a history read (F-14b Technical Plan §5, plan item
 * 11). The api derives every view (F14b-D8); this only places things at the
 * slider's moment, on the Map current then, and shapes the response for the
 * map, the timelines and the events table. Times are milliseconds since the
 * epoch.
 */
import type {
  RobotStatus,
  TimelineLane,
  TimelineMark,
  TimelineTick,
} from "@humanagi/design-system";
import { MAX_JOIN_GAP_MS } from "@humanagi/shared/maps/path";
import {
  Flag,
  FlagOff,
  Camera,
  CirclePlay,
  CircleStop,
  MapPin,
  Map as MapIcon,
  OctagonAlert,
  OctagonX,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";
import type {
  History,
  HistoryAt,
  HistoryFrame,
  HistoryRobot,
  RouteGraph,
} from "../pages/maps/maps-api";
import type { Track, TrackLatest, TrackSnapshot } from "./pose-store";

/**
 * The first read with the second read's events, event gaps and commands
 * (F14b-R4's fallback): before the second answers, the first alone, whose
 * event parts are empty.
 */
export function withEvents(main: History | undefined, events: History | undefined) {
  if (main === undefined || events === undefined) return main;
  const byId = new Map(events.robots.map((r) => [r.robotId, r]));
  return {
    ...main,
    eventTypes: events.eventTypes,
    strings: events.strings,
    robots: main.robots.map((r) => {
      const e = byId.get(r.robotId);
      return e === undefined
        ? r
        : { ...r, events: e.events, eventGaps: e.eventGaps, commands: e.commands };
    }),
  };
}

export interface KeptPointView {
  t: number;
  x: number | null;
  y: number | null;
  h: number | null;
  frame: HistoryFrame;
  mapId: string | null;
  basis: "reported" | "assumed" | null;
  reason: "unknown_version" | "before_first_map" | null;
}

export const msOf = (history: History, seconds: number): number =>
  Date.parse(history.from) + seconds * 1000;

/** A robot's kept points with their placement, from the placement runs. */
export function keptPoints(history: History, robot: HistoryRobot): KeptPointView[] {
  const out: KeptPointView[] = [];
  for (const run of robot.placement) {
    for (let i = run.first; i <= run.last; i += 1) {
      out.push({
        t: msOf(history, robot.points.t[i] ?? 0),
        x: robot.points.x[i] ?? null,
        y: robot.points.y[i] ?? null,
        h: robot.points.h[i] ?? null,
        frame: run.frame,
        mapId: run.map === null ? null : (history.maps[run.map]?.mapId ?? null),
        basis: run.basis,
        reason: run.reason,
      });
    }
  }
  return out;
}

/** The Map period current at the moment: the latest one that began at or before it. */
export function mapAt(
  history: History,
  momentMs: number,
): { mapId: string; versionNumber: number } | null {
  let best: History["periods"][number] | undefined;
  for (const p of history.periods) {
    if (Date.parse(p.currentFrom) > momentMs) continue;
    if (best === undefined || Date.parse(p.currentFrom) >= Date.parse(best.currentFrom)) best = p;
  }
  return best === undefined ? null : { mapId: best.mapId, versionNumber: best.versionNumber };
}

/** The nearest kept point at or before the moment, or null in a gap (more than 30 s before). */
export function pointAt(points: readonly KeptPointView[], momentMs: number): KeptPointView | null {
  let lo = 0;
  let hi = points.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((points[mid]?.t ?? Infinity) <= momentMs) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const p = points[found];
  return p === undefined || momentMs - p.t > MAX_JOIN_GAP_MS ? null : p;
}

/** The latest position at the moment, in F-14a's shape, placed against the drawn Map. */
function latestOf(p: KeptPointView, mapId: string): TrackLatest {
  const base = {
    at: p.t,
    frame: p.frame,
    x: p.x,
    y: p.y,
    heading: p.h,
    confidence: null,
    mapVersion: 0,
  };
  if (p.frame === "unknown") return { ...base, basis: null, onMap: false, reason: "not_localized" };
  if (p.frame === "geo") return { ...base, basis: null, onMap: false, reason: "gps" };
  if (p.reason !== null) return { ...base, basis: null, onMap: false, reason: p.reason };
  if (p.mapId !== mapId) return { ...base, basis: p.basis, onMap: false, reason: "replaced_map" };
  return { ...base, basis: p.basis, onMap: true };
}

/** Tracks for `MapView` at the moment: each robot's kept points on the drawn Map, and its place then. */
export function tracksAt(history: History, momentMs: number, mapId: string): TrackSnapshot {
  const out = new Map<string, Track>();
  for (const robot of history.robots) {
    const points = keptPoints(history, robot);
    const at = pointAt(points, momentMs);
    out.set(robot.robotId, {
      robotId: robot.robotId,
      topSpeedMps: robot.topSpeedMps,
      latest: at === null ? null : latestOf(at, mapId),
      points: points
        .filter((p) => p.mapId === mapId && p.frame === "map" && p.x !== null && p.y !== null)
        .map((p) => ({ t: p.t, x: p.x ?? 0, y: p.y ?? 0 })),
    });
  }
  return out;
}

/**
 * The tracks with each robot's moment sample as its place (Technical Plan §5,
 * "Moment read"): after the slider's release, the marker moves to the last
 * stored sample at or before the moment. A robot with no sample keeps its track.
 */
export function withSample(
  tracks: TrackSnapshot,
  sample: HistoryAt | undefined,
  mapId: string,
): TrackSnapshot {
  if (sample === undefined) return tracks;
  const out = new Map(tracks);
  for (const r of sample.robots) {
    const track = out.get(r.robotId);
    if (track === undefined || r.at === null || r.frame === null) continue;
    out.set(r.robotId, {
      ...track,
      latest: latestOf(
        {
          t: Date.parse(r.at),
          x: r.x,
          y: r.y,
          h: r.h,
          frame: r.frame,
          mapId: r.mapId,
          basis: r.basis,
          reason: r.reason,
        },
        mapId,
      ),
    });
  }
  return out;
}

/** Stops on the drawn Map, for the map's stop markers. */
export function stopsOn(history: History, mapId: string): { id: string; x: number; y: number }[] {
  return history.robots.flatMap((robot) =>
    robot.stops
      .filter((s) => history.maps[s.map]?.mapId === mapId)
      .map((s) => ({ id: `${robot.robotId}.stop.${s.from}`, x: s.x, y: s.y })),
  );
}

/** The route graph's named nodes. */
export function namedNodes(
  graph: RouteGraph | null,
): { id: number; x: number; y: number; name: string }[] {
  return (graph?.nodes ?? [])
    .filter((n): n is typeof n & { name: string } => typeof n.name === "string" && n.name !== "")
    .map((n) => ({ id: n.id, x: n.x, y: n.y, name: n.name }));
}

/** A state span's robot status (CLAUDE.md §20.4): error, paused, then the activity. */
export function statusOf(span: HistoryRobot["states"][number]): RobotStatus | null {
  if (span.kind === "offline") return "offline";
  if (span.kind !== "state") return null;
  if (span.error !== undefined) return "error";
  if (span.paused === true) return "paused";
  const a = span.activity ?? "idle";
  const known: RobotStatus[] = [
    "idle",
    "charging",
    "inspecting",
    "guiding",
    "navigating",
    "maintenance",
    "error",
    "paused",
  ];
  return (known as string[]).includes(a) ? (a as RobotStatus) : "idle";
}

const STATUS_WORD: Record<RobotStatus, string> = {
  idle: "Idle",
  charging: "Charging",
  inspecting: "Inspecting",
  guiding: "Guiding",
  navigating: "Navigating",
  paused: "Paused",
  error: "Error",
  offline: "Offline",
  maintenance: "Maintenance",
};

/** Event words and icons (F-46 types); "node reported" until the team confirms the node (F-46). */
const EVENT: Record<string, { word: string; icon: LucideIcon }> = {
  mission_started: { word: "Mission started", icon: CirclePlay },
  mission_finished: { word: "Mission finished", icon: CircleStop },
  waypoint_reached: { word: "Waypoint reported", icon: Flag },
  waypoint_skipped: { word: "Waypoint skipped", icon: FlagOff },
  capture_done: { word: "Capture done", icon: Camera },
  error_raised: { word: "Error raised", icon: OctagonAlert },
  error_cleared: { word: "Error cleared", icon: OctagonX },
  arrived: { word: "Arrived", icon: MapPin },
};
export const eventWord = (type: string): string => EVENT[type]?.word ?? "Event of an unknown type";

export type EntryKind = "stop" | "gap" | "state" | "event" | "command" | "remap";

/** One timeline entry: a timeline button, an events-table row and a slider jump. */
export interface Entry {
  key: string;
  robotId: string | null;
  kind: EntryKind;
  at: number;
  to: number | null;
  word: string;
  node: string | null;
  detail: string;
  icon: LucideIcon | null;
}

const minutes = (ms: number): string => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? `${Math.round(ms / 1000)} s` : `${m} min`;
};

/** Every entry of the history, in time order (stops, gaps, states, events, commands, re-maps). */
export function entriesOf(history: History): Entry[] {
  const out: Entry[] = [];
  const str = (i: number | null | undefined): string | null =>
    i === null || i === undefined ? null : (history.strings[i] ?? null);
  for (const robot of history.robots) {
    const id = robot.robotId;
    for (const s of robot.stops) {
      const at = msOf(history, s.from);
      const to = msOf(history, s.to);
      out.push({
        key: `${id}.stop.${at}`,
        robotId: id,
        kind: "stop",
        at,
        to,
        word: "Stop",
        node: null,
        detail: minutes(to - at),
        icon: null,
      });
    }
    for (const g of robot.gaps) {
      const at = msOf(history, g.from);
      const to = msOf(history, g.to);
      const word =
        g.kind === "no_position"
          ? "No position recorded"
          : g.kind === "not_localized"
            ? "Not localized"
            : "Off the map frame";
      out.push({
        key: `${id}.gap.${at}`,
        robotId: id,
        kind: "gap",
        at,
        to,
        word,
        node: null,
        detail: minutes(to - at),
        icon: null,
      });
    }
    for (const s of robot.states) {
      const at = msOf(history, s.from);
      const to = msOf(history, s.to);
      const status = statusOf(s);
      const word =
        s.kind === "unknown"
          ? "State unknown"
          : s.kind === "other_site"
            ? "At another site"
            : STATUS_WORD[status ?? "idle"];
      const detail = [s.missionName, s.error?.message ?? s.error?.reason]
        .filter((v) => v !== null && v !== undefined && v !== "")
        .join(" · ");
      out.push({
        key: `${id}.state.${at}`,
        robotId: id,
        kind: "state",
        at,
        to,
        word,
        node: null,
        detail,
        icon: null,
      });
    }
    robot.events.t.forEach((t, i) => {
      const at = msOf(history, t);
      const type = history.eventTypes[robot.events.type[i] ?? -1] ?? "";
      const nodeName = str(robot.events.nodeName[i]);
      const node = robot.events.node[i] ?? null;
      out.push({
        key: `${id}.event.${at}.${i}`,
        robotId: id,
        kind: "event",
        at,
        to: null,
        word:
          eventWord(type) +
          (robot.events.previousBoot[i] === true ? " (before a reboot; time unknown)" : ""),
        node: node === null ? null : `${nodeName ?? `node ${node}`} (node reported)`,
        detail: str(robot.events.reason[i]) ?? "",
        icon: EVENT[type]?.icon ?? Flag,
      });
    });
    for (const g of robot.eventGaps) {
      const at = msOf(history, g.from);
      out.push({
        key: `${id}.gap.${at}.events`,
        robotId: id,
        kind: "gap",
        at,
        to: msOf(history, g.to),
        word: "Events may be missing",
        node: null,
        detail: "",
        icon: null,
      });
    }
    for (const c of robot.commands) {
      const at = msOf(history, c.at);
      out.push({
        key: `${id}.command.${at}`,
        robotId: id,
        kind: "command",
        at,
        to: null,
        word: `Command: ${c.verb.replace(/_/g, " ")}`,
        node: null,
        detail: c.rejectReason === null ? c.state : `${c.state}: ${c.rejectReason}`,
        icon: SquareTerminal,
      });
    }
  }
  const fromMs = Date.parse(history.from);
  const toMs = Date.parse(history.to);
  history.periods.forEach((p, i) => {
    const at = Date.parse(p.currentFrom);
    if (i === 0 || at < fromMs || at > toMs) return;
    out.push({
      key: `remap.${at}`,
      robotId: null,
      kind: "remap",
      at,
      to: null,
      word: "Site re-mapped",
      node: null,
      detail: `version ${p.versionNumber}; positions placed by time are assumed`,
      icon: MapIcon,
    });
  });
  return out.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}

/** A robot's timeline lanes and marks (StatusTimeline), labels in site time. */
export function timelineOf(
  entries: readonly Entry[],
  robotId: string,
  clock: (ms: number) => string,
): { lanes: TimelineLane[]; marks: TimelineMark[] } {
  const own = entries.filter((e) => e.robotId === robotId || e.robotId === null);
  const span = (e: Entry) =>
    `${e.word} ${clock(e.at)}–${clock(e.to ?? e.at)}${e.detail !== "" ? ` · ${e.detail}` : ""}`;
  const state: TimelineLane = { id: "state", label: "State", spans: [] };
  const position: TimelineLane = { id: "position", label: "Position", spans: [] };
  const events: TimelineLane = { id: "events", label: "Events recorded", spans: [] };
  const marks: TimelineMark[] = [];
  for (const e of own) {
    if (e.kind === "state") {
      const status = (Object.keys(STATUS_WORD) as RobotStatus[]).find(
        (s) => STATUS_WORD[s] === e.word,
      );
      state.spans.push({
        id: e.key,
        from: e.at,
        to: e.to ?? e.at,
        label: span(e),
        ...(status !== undefined ? { status } : { pattern: "dashed" as const }),
      });
    } else if (e.kind === "stop") {
      position.spans.push({ id: e.key, from: e.at, to: e.to ?? e.at, label: span(e) });
    } else if (e.kind === "gap") {
      (e.word === "Events may be missing" ? events : position).spans.push({
        id: e.key,
        from: e.at,
        to: e.to ?? e.at,
        label: span(e),
        pattern: "dashed",
      });
    } else if (e.icon !== null) {
      marks.push({
        id: e.key,
        at: e.at,
        label: `${e.word} ${clock(e.at)}${e.node !== null ? ` · ${e.node}` : ""}${e.detail !== "" ? ` · ${e.detail}` : ""}`,
        icon: e.icon,
      });
    }
  }
  return { lanes: [state, position, events], marks };
}

/** Axis ticks in site time; where the UTC offset changes, the tick says so. */
export function ticksOf(fromMs: number, toMs: number, timeZone: string): TimelineTick[] {
  const span = toMs - fromMs;
  const step = span <= 3_600_000 ? 15 * 60_000 : span <= 4 * 3_600_000 ? 30 * 60_000 : 3_600_000;
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const offset = new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "shortOffset" });
  const offsetOf = (ms: number) =>
    offset.formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName")?.value ?? "";
  const out: TimelineTick[] = [];
  let previous = offsetOf(fromMs);
  for (let t = Math.ceil(fromMs / step) * step; t <= toMs; t += step) {
    const now = offsetOf(t);
    out.push(
      now !== previous
        ? { at: t, label: `${clock.format(new Date(t))} · ${now}`, offsetChange: true }
        : { at: t, label: clock.format(new Date(t)) },
    );
    previous = now;
  }
  return out;
}
