/**
 * The selected robot's popover on the live map (F-14a Technical Plan §8): its
 * name and status; x, y (m) and heading (°); localization confidence; the Map,
 * version and basis; last seen in the site's time zone (F-14b: in History mode,
 * the moment read's age instead); the version given to it (F-15a); "Open robot". Nothing else: commands stay on
 * the robot page.
 */
import { StatusChip, type RobotStatus } from "@humanagi/design-system";
import { Link } from "@tanstack/react-router";
import type { TrackLatest } from "../../map/pose-store";
import { confidenceText, seenText } from "./words";

export interface RobotPopoverProps {
  robotId: string;
  name: string;
  status: RobotStatus;
  latest: TrackLatest;
  /** "Map 2 · v7 (reported)" or "… (assumed — the robot does not report its map)". */
  place: string;
  lastSeenAt: number | null;
  now: number;
  timeZone: string;
  /** In place of the "Last seen" row (F-14b History mode: "At the moment", "position 4 s before"). */
  seen?: { term: string; value: string };
  /** F-15a: the version the robot was given last; null when never given one. */
  versionGiven?: number | null;
}

/** Radians, counter-clockwise from the map's x axis, as whole degrees 0–359. */
export function headingDegrees(radians: number): number {
  return ((Math.round((radians * 180) / Math.PI) % 360) + 360) % 360;
}

export function RobotPopover(props: RobotPopoverProps) {
  const { robotId, name, status, latest, place, lastSeenAt, now, timeZone, seen } = props;
  const given = props.versionGiven;
  const rows: [string, string][] = [
    ["Position", `x ${latest.x?.toFixed(2) ?? "—"} m · y ${latest.y?.toFixed(2) ?? "—"} m`],
    ["Heading", latest.heading === null ? "—" : `${headingDegrees(latest.heading)}°`],
    ["Localization", confidenceText(latest.confidence)],
    ["Map", place],
    seen !== undefined
      ? [seen.term, seen.value]
      : ["Last seen", seenText(lastSeenAt, now, timeZone)],
    ...(given === undefined
      ? []
      : [["Version given", given === null ? "None yet" : `v${given}`] as [string, string]]),
  ];
  return (
    <div
      role="dialog"
      aria-label={`${name} on the map`}
      className="flex w-72 flex-col gap-3 rounded-lg bg-hf-overlay p-4 shadow-hf-overlay"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-h3 text-hf-primary">{name}</span>
        <StatusChip status={status} />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-small text-hf-secondary">{term}</dt>
            <dd className="font-data text-data text-hf-primary tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <Link to="/fleet/$robotId" params={{ robotId }} className="text-body text-hf-accent">
        Open robot
      </Link>
    </div>
  );
}
