/**
 * The live map's words (F-14a Technical Plan §8; CLAUDE.md §20.8), shared by
 * the live map page and the robot page's panel without either importing the
 * other's components.
 */
import type { Track } from "../../map/pose-store";
import type { LiveMapStatus } from "../../map/use-live-map";
import { ago } from "../fleet/view";
import type { NotOnMapReason } from "../maps/maps-api";

export const STATUS_TEXT: Record<LiveMapStatus, string> = {
  live: "Live",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  unavailable: "Live positions are not available on this server",
};

/** Technical Plan §8's sentences; CUJ 4 and the tests use them word for word. */
export function reasonSentence(reason: NotOnMapReason, mapLabel?: string): string {
  switch (reason) {
    case "no_position_at_site":
      return "No position recorded at this site";
    case "before_first_map":
      return "Position from before this site's first map";
    case "not_localized":
      return "Not localized";
    case "gps":
      return "Reports a GPS position";
    case "replaced_map":
      return `On ${mapLabel ?? "a replaced map"}, replaced`;
    case "unknown_version":
      return "Reports an unknown map version";
  }
}

/** Why a robot is not drawn, or null when it is (or positions are not available). */
export function notOnMap(track: Track | undefined): NotOnMapReason | null {
  const latest = track?.latest ?? null;
  if (latest === null) return "no_position_at_site";
  if (latest.onMap && latest.x !== null && latest.y !== null) return null;
  return latest.reason ?? "no_position_at_site";
}

/** Confidence in %, with the word "Low" below 50 % (MapMarkers.md: never colour alone). */
export function confidenceText(confidence: number | null | undefined): string {
  if (confidence === null || confidence === undefined) return "—";
  const percent = Math.round(confidence * 100);
  return confidence < 0.5 ? `${percent} % · Low` : `${percent} %`;
}

/** "10:42 · 4 min ago" in the site's time zone, 24-hour. */
export function seenText(at: number | null, now: number, timeZone: string): string {
  if (at === null) return "Never";
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(at));
  return `${clock} · ${ago(now - at)}`;
}
