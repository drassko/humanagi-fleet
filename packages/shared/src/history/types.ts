/**
 * The history read's shared types (F-14b Technical Plan §2, §4). Times are
 * milliseconds since the Unix epoch. Browser-safe: it imports nothing.
 */

export type Frame = "map" | "geo" | "unknown";
export type Basis = "reported" | "assumed";
export type PlacementReason = "unknown_version" | "before_first_map";

/** A kept point: the last stored sample in its bucket, placed on a Map. */
export interface KeptPoint {
  t: number;
  frame: Frame;
  x: number | null;
  y: number | null;
  h: number | null;
  mapId: string | null;
  basis: Basis | null;
  reason: PlacementReason | null;
}

/** Consecutive kept points sharing a frame, a Map, a basis and a reason. */
export interface PlacementRun {
  first: number;
  last: number;
  frame: Frame;
  mapId: string | null;
  basis: Basis | null;
  reason: PlacementReason | null;
}

export interface Stop {
  from: number;
  to: number;
  x: number;
  y: number;
  mapId: string;
  openStart: boolean;
  openEnd: boolean;
}

export type GapKind = "no_position" | "not_localized" | "off_frame";

export interface Gap {
  from: number;
  to: number;
  kind: GapKind;
}

/** One row of `app.robot_state_changes` (F-45), as the history read needs it. */
export interface StateRow {
  time: number;
  siteId: string | null;
  gapBefore: boolean;
  connected: boolean;
  activity: string | null;
  paused: boolean;
  errorReason: string | null;
  errorMessage: string | null;
  runId: string | null;
  missionName: string | null;
}

export type StateSpanKind = "state" | "unknown" | "offline" | "other_site";

export interface StateSpan {
  from: number;
  to: number;
  kind: StateSpanKind;
  activity?: string | null;
  paused?: boolean;
  error?: { reason: string | null; message: string | null };
  runId?: string | null;
  missionName?: string | null;
}

/** One row of `app.robot_events` (F-46), as the history read needs it. */
export interface EventRow {
  time: number;
  receivedAt: number;
  /** The Envelope's seq, as a decimal string (a bigint). */
  receivedSeq: string;
  fromPreviousBoot: boolean;
  gapBefore: boolean;
  type: string;
  runId: string | null;
  nodeId: number | null;
  nodeName: string | null;
  reason: string | null;
}

export interface OrderedEvent extends EventRow {
  /** Where the event is placed on the timeline (Technical Plan §4, "Event order"). */
  displayTime: number;
}

/** One operator command (`app.commands`), as the history read needs it. */
export interface CommandRow {
  /** `created_at`, set by the database when the api queued it. */
  at: number;
  verb: string;
  state: string;
  answeredAt: number | null;
  rejectReason: string | null;
}

export interface Span {
  from: number;
  to: number;
}
