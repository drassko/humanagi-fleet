/**
 * One robot marker drawn as SVG (MapMarkers.md; F-14a Technical Plan §9): the
 * same shape and colours the map view draws in WebGL, from `robotMarker`, in the
 * same order: wedge edge, halo disk, body, rings, wedge. For
 * the live map's legend and for the stories, axe and contrast checks. The wedge
 * points up. Colour is never the only signal: the label names the state.
 */
import { cn } from "../lib/cn";
import type { RobotStatus } from "../reserved/tones";
import { robotMarker } from "./map-markers";

export interface MapMarkerSwatchProps {
  status: RobotStatus;
  selected?: boolean;
  offline?: boolean;
  error?: boolean;
  /** The accessible name; defaults to the state in words ("Navigating robot, selected"). */
  label?: string;
}

const WORD: Record<RobotStatus, string> = {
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

export function MapMarkerSwatch({ status, selected, offline, error, label }: MapMarkerSwatchProps) {
  const m = robotMarker(status, {
    ...(selected === undefined ? {} : { selected }),
    ...(offline === undefined ? {} : { offline }),
    ...(error === undefined ? {} : { error }),
  });
  const wedgeTip = m.wedge === null ? 0 : m.radius + m.wedge.length;
  const extent = Math.ceil(Math.max(m.halo.radius, wedgeTip + m.halo.width) + 1);
  const size = extent * 2;
  const name =
    label ??
    [
      `${WORD[offline === true ? "offline" : status]} robot`,
      error === true && status !== "error" ? "last state error" : null,
      selected === true ? "selected" : null,
    ]
      .filter((p): p is string => p !== null)
      .join(", ");
  const wedge =
    m.wedge === null
      ? null
      : `${-m.wedge.halfWidth},${-(m.radius - 3)} ${m.wedge.halfWidth},${-(m.radius - 3)} 0,${-wedgeTip}`;
  return (
    <svg
      role="img"
      aria-label={name}
      width={size}
      height={size}
      viewBox={`${-extent} ${-extent} ${size} ${size}`}
      className="inline-block shrink-0"
    >
      {/* The halo: a map-free edge around the wedge and a map-free disk under the marker. */}
      {wedge !== null && (
        <polygon
          points={wedge}
          className={cn(m.halo.fillClass, m.halo.strokeClass)}
          strokeWidth={m.halo.width * 2}
          strokeLinejoin="round"
        />
      )}
      <circle r={m.halo.radius} className={m.halo.fillClass} />
      {m.hollow === null ? (
        <circle r={m.radius} className={m.fillClass} />
      ) : (
        <circle
          r={m.radius - m.outlineWidth / 2}
          className={cn("fill-none", m.strokeClass)}
          strokeWidth={m.outlineWidth}
          {...(m.dash === null ? {} : { strokeDasharray: m.dash.join(" ") })}
        />
      )}
      {m.rings.map((ring) => (
        <circle
          key={ring.strokeClass}
          r={ring.radius}
          className={cn("fill-none", ring.strokeClass, ring.pulse && "motion-safe:animate-pulse")}
          strokeWidth={ring.width}
        />
      ))}
      {/* The wedge over the rings, so the heading shows on a selected marker. */}
      {wedge !== null && <polygon points={wedge} className={m.fillClass} />}
    </svg>
  );
}
