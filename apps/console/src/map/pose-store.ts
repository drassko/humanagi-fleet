/**
 * The live map's positions (F-14a Technical Plan §1, §5, §6; plan item 40):
 * per robot, its newest position placed on the drawn Map, and its last hour of
 * points on that Map. Filled from the positions read; live positions are
 * appended when they are newer than the robot's last point; points older than
 * an hour are trimmed; a full read replaces everything (after a reconnect, a
 * resync or a map change). Pages read it with `useSyncExternalStore`.
 *
 * Live positions are placed with the same rule as the read (`mapOfPosition`,
 * with the periods of F-13's maps read), so stored and live points agree.
 */
import { mapOfPosition, type MapPeriod } from "@humanagi/shared/maps/map-rule";
import type { LatestPosition, MapPeriodRow, Positions } from "../pages/maps/maps-api";
import type { LivePosition } from "../shell/live";

/** How long a path is kept (Technical Plan §5). */
export const PATH_SPAN_MS = 60 * 60 * 1000;

export interface TrackPoint {
  /** Milliseconds since the Unix epoch. */
  t: number;
  x: number;
  y: number;
}

/** A robot's newest position, as the read gives it, with its time in milliseconds. */
export type TrackLatest = Omit<LatestPosition, "at"> & { at: number };

export interface Track {
  robotId: string;
  topSpeedMps: number | null;
  latest: TrackLatest | null;
  /** Oldest first, on the drawn Map only. */
  points: readonly TrackPoint[];
}

export type TrackSnapshot = ReadonlyMap<string, Track>;

export function periodsOf(rows: readonly MapPeriodRow[] | undefined): MapPeriod[] {
  return (rows ?? []).map((p) => ({
    number: p.number,
    mapId: p.mapId,
    currentFrom: Date.parse(p.currentFrom),
  }));
}

/** A live position placed on the drawn Map by the Map rule (Technical Plan §6, §8's codes). */
export function placeLive(
  position: LivePosition,
  periods: readonly MapPeriod[],
  mapId: string,
): TrackLatest {
  const p = position.pose;
  if (p.frame === "unknown") {
    return {
      at: position.at,
      frame: "unknown",
      x: null,
      y: null,
      heading: null,
      confidence: null,
      mapVersion: 0,
      basis: null,
      onMap: false,
      reason: "not_localized",
    };
  }
  if (p.frame === "geo") {
    return {
      at: position.at,
      frame: "geo",
      x: null,
      y: null,
      heading: p.heading,
      confidence: null,
      mapVersion: 0,
      basis: null,
      onMap: false,
      reason: "gps",
    };
  }
  const base = {
    at: position.at,
    frame: "map" as const,
    x: p.x,
    y: p.y,
    heading: p.heading,
    confidence: p.confidence,
    mapVersion: p.mapVersion,
  };
  const placed = mapOfPosition(periods, { mapVersion: p.mapVersion, at: position.at });
  if ("reason" in placed) return { ...base, basis: null, onMap: false, reason: placed.reason };
  if (placed.mapId !== mapId) {
    return {
      ...base,
      basis: placed.basis,
      onMap: false,
      reason: "replaced_map",
      reasonMapId: placed.mapId,
    };
  }
  return { ...base, basis: placed.basis, onMap: true };
}

export class PoseStore {
  private tracks = new Map<string, Track>();
  private snapshot: TrackSnapshot = new Map();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly mapId: string,
    private periods: readonly MapPeriod[],
    private readonly now: () => number = Date.now,
  ) {}

  /** The site's periods changed (a map change re-read the maps). */
  setPeriods(periods: readonly MapPeriod[]): void {
    this.periods = periods;
  }

  /** Replaces everything with a full positions read. */
  load(read: Positions): void {
    const from = Date.parse(read.from);
    const tracks = new Map<string, Track>();
    for (const r of read.robots) {
      const points: TrackPoint[] = r.points.t.map((t, i) => ({
        t: from + t * 1000,
        x: r.points.x[i] ?? 0,
        y: r.points.y[i] ?? 0,
      }));
      tracks.set(r.robotId, {
        robotId: r.robotId,
        topSpeedMps: r.topSpeedMps,
        latest: r.latest === null ? null : { ...r.latest, at: Date.parse(r.latest.at) },
        points,
      });
    }
    this.tracks = tracks;
    this.trim();
    this.publish();
  }

  /** Adds a live position; a point not newer than the robot's last is dropped. */
  add(position: LivePosition): void {
    const track = this.tracks.get(position.robotId) ?? {
      robotId: position.robotId,
      topSpeedMps: null,
      latest: null,
      points: [],
    };
    const latest = placeLive(position, this.periods, this.mapId);
    const newer = track.latest === null || latest.at > track.latest.at;
    const last = track.points[track.points.length - 1];
    const onMap = latest.onMap && latest.x !== null && latest.y !== null;
    const point = onMap && (last === undefined || latest.at > last.t);
    if (!newer && !point) return;
    this.tracks.set(position.robotId, {
      ...track,
      latest: newer ? latest : track.latest,
      points:
        point && latest.x !== null && latest.y !== null
          ? [...track.points, { t: latest.at, x: latest.x, y: latest.y }]
          : track.points,
    });
    this.trim();
    this.publish();
  }

  /** Drops points older than an hour. */
  private trim(): void {
    const cutoff = this.now() - PATH_SPAN_MS;
    for (const [id, track] of this.tracks) {
      const first = track.points.findIndex((p) => p.t >= cutoff);
      if (first === 0) continue;
      this.tracks.set(id, { ...track, points: first < 0 ? [] : track.points.slice(first) });
    }
  }

  private publish(): void {
    this.snapshot = new Map(this.tracks);
    for (const l of this.listeners) l();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): TrackSnapshot => this.snapshot;
}
