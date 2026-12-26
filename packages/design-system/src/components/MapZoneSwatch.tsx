/**
 * A map zone drawn as SVG (MapMarkers.md, F-15a): the same fills and dashed
 * outlines the editor and the live map draw in WebGL, from `mapZoneTone`, for
 * legends and for the stories, axe and contrast checks. Colour is never the
 * only signal: the label names the kind, and a speed zone shows its limit.
 */
import { mapZoneTone } from "../reserved/tones";

export type MapZoneKind = "wall" | "no_go" | "speed";

export interface MapZoneSwatchProps {
  kind: MapZoneKind;
  /** A speed zone's limit in m/s, printed inside it. */
  limitMps?: number;
  /** The accessible name; defaults to the kind in words ("No-go zone"). */
  label?: string;
}

const WORD: Record<MapZoneKind, string> = {
  wall: "Wall",
  no_go: "No-go zone",
  speed: "Speed zone",
};

export function MapZoneSwatch({ kind, limitMps, label }: MapZoneSwatchProps) {
  const name =
    label ??
    (kind === "speed" && limitMps !== undefined ? `${WORD[kind]}, ${limitMps} m/s` : WORD[kind]);
  return (
    <svg role="img" aria-label={name} width={56} height={32} viewBox="0 0 56 32">
      {kind === "wall" ? (
        <line
          x1={4}
          y1={16}
          x2={52}
          y2={16}
          className={mapZoneTone.wall.strokeClass}
          strokeWidth={2}
          strokeDasharray="4 3"
        />
      ) : (
        <rect
          x={3}
          y={3}
          width={50}
          height={26}
          rx={2}
          className={`${kind === "no_go" ? mapZoneTone.noGo.fillClass : mapZoneTone.speed.fillClass} ${kind === "no_go" ? mapZoneTone.noGo.strokeClass : mapZoneTone.speed.strokeClass}`}
          strokeWidth={1.5}
          strokeDasharray="4 3"
        />
      )}
    </svg>
  );
}
