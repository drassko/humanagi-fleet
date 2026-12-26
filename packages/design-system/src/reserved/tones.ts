/**
 * The only place reserved status and severity colours may appear (rule 22,
 * F-01, ADR-0038). Components import a named treatment; they never write these
 * classes. Each entry cites the guideline that sanctions it. Class strings stay
 * full literals so Tailwind finds them. Adding an entry needs a guideline line.
 */

export type RobotStatus =
  | "idle"
  | "charging"
  | "inspecting"
  | "guiding"
  | "navigating"
  | "paused"
  | "error"
  | "offline"
  | "maintenance";

export type Severity = "critical" | "alarm" | "warning" | "info" | "ok";

/** StatusChip and StatusTimeline's state spans (CLAUDE.md §20.4; StatusChip.md, StatusTimeline.md): 14 % tint and icon colour; Offline is hollow. */
export const statusTone: Record<RobotStatus, { chipClass: string; iconClass: string }> = {
  idle: { chipClass: "bg-hf-status-idle-tint", iconClass: "text-hf-status-idle" },
  charging: { chipClass: "bg-hf-status-charging-tint", iconClass: "text-hf-status-charging" },
  inspecting: { chipClass: "bg-hf-status-inspecting-tint", iconClass: "text-hf-status-inspecting" },
  guiding: { chipClass: "bg-hf-status-guiding-tint", iconClass: "text-hf-status-guiding" },
  navigating: { chipClass: "bg-hf-status-navigating-tint", iconClass: "text-hf-status-navigating" },
  paused: { chipClass: "bg-hf-status-paused-tint", iconClass: "text-hf-status-paused" },
  error: { chipClass: "bg-hf-status-error-tint", iconClass: "text-hf-status-error" },
  offline: { chipClass: "border border-hf-status-offline", iconClass: "text-hf-status-offline" },
  maintenance: {
    chipClass: "bg-hf-status-maintenance-tint",
    iconClass: "text-hf-status-maintenance",
  },
};

/** SeverityBadge (CLAUDE.md §20.4; SeverityBadge.md): outline badge; Critical is filled. */
export const severityTone: Record<Severity, string> = {
  critical: "border border-hf-sev-critical bg-hf-sev-critical text-hf-on-accent",
  alarm: "border border-hf-sev-alarm text-hf-sev-alarm",
  warning: "border border-hf-sev-warning text-hf-sev-warning",
  info: "border border-hf-sev-info text-hf-sev-info",
  ok: "border border-hf-sev-ok text-hf-sev-ok",
};

/** Button `danger` (CLAUDE.md §20.6; Button.md): status-error outline, 12 % hover tint. Menu items use dangerMenuItem. */
export const dangerAction =
  "border border-hf-status-error text-hf-status-error hover:bg-hf-status-error-hover";

/**
 * Menu `danger` items (Menu.md): status-error text on the menu's own highlight
 * (bg-raised). Not dangerAction: its 12 % tint over bg-overlay leaves the text
 * below 4.5:1 in the dark theme.
 */
export const dangerMenuItem = "text-hf-status-error";

/** Field errors (CLAUDE.md §20.6; Field.md): text, control border and icon in status-error. */
export const fieldError = {
  textClass: "text-hf-status-error",
  borderClass: "border-hf-status-error",
  iconClass: "text-hf-status-error",
} as const;

/** SideNav Alarms count badge (CLAUDE.md §20.5; SideNav.md): sev-alarm fill, on-accent count. */
export const alarmBadge = "bg-hf-sev-alarm text-hf-on-accent";

/** Notice `error` tone (Notice.md; author decision R3, Field as the precedent). */
export const noticeError = {
  textClass: "text-hf-status-error",
  iconClass: "text-hf-status-error",
} as const;

/**
 * Telemetry's battery fill (CLAUDE.md §20.6; Telemetry.md): status-charging
 * above 30 %, status-paused at 15–30 %, status-error below 15 %.
 */
export const batteryLevel = {
  ok: "bg-hf-status-charging",
  low: "bg-hf-status-paused",
  critical: "bg-hf-status-error",
} as const;

/**
 * StopButton (CLAUDE.md §20.6; StopButton.md): 2 px status-error border, 14 %
 * tint, text-primary label, status-error icon, and the press-and-hold fill.
 */
export const stopAction = {
  buttonClass: "border-2 border-hf-status-error bg-hf-status-error-tint text-hf-primary",
  iconClass: "text-hf-status-error",
  fillClass: "bg-hf-status-error",
} as const;

/** KpiTile (CLAUDE.md §20.6; KpiTile.md): a delta that is bad for the user. */
export const kpiBadDelta = "text-hf-sev-alarm";

/**
 * RobotCard's alert line (RobotCard.md): the latched error in sev-critical, the
 * "send a new stop" prompt in sev-warning; 12 % tint, severity icon, text-primary.
 */
export const robotAlert = {
  error: { lineClass: "bg-hf-sev-critical-tint", iconClass: "text-hf-sev-critical" },
  warning: { lineClass: "bg-hf-sev-warning-tint", iconClass: "text-hf-sev-warning" },
} as const;

/**
 * MapMarkers (MapMarkers.md, F-14a): "Robot: 20px circle in its `status-*`
 * colour with a heading wedge; selected = 2px `accent` ring; Offline = hollow,
 * dashed, at last known pose; Error = extra ring in `status-error`." CLAUDE.md
 * §20.4's marker column: Maintenance is hollow with a solid outline. The map
 * draws in WebGL, so it reads the colour through the CSS variable named by
 * `fillClass` (`fill-hf-NAME` → `--NAME`); MapMarkerSwatch uses the
 * classes. `hollow` markers are drawn as an outline in `strokeClass`, `dashed` or solid.
 */
export const mapMarkerTone: Record<
  RobotStatus,
  { fillClass: string; strokeClass: string; hollow: boolean; dashed: boolean }
> = {
  idle: {
    fillClass: "fill-hf-status-idle",
    strokeClass: "stroke-hf-status-idle",
    hollow: false,
    dashed: false,
  },
  charging: {
    fillClass: "fill-hf-status-charging",
    strokeClass: "stroke-hf-status-charging",
    hollow: false,
    dashed: false,
  },
  inspecting: {
    fillClass: "fill-hf-status-inspecting",
    strokeClass: "stroke-hf-status-inspecting",
    hollow: false,
    dashed: false,
  },
  guiding: {
    fillClass: "fill-hf-status-guiding",
    strokeClass: "stroke-hf-status-guiding",
    hollow: false,
    dashed: false,
  },
  navigating: {
    fillClass: "fill-hf-status-navigating",
    strokeClass: "stroke-hf-status-navigating",
    hollow: false,
    dashed: false,
  },
  paused: {
    fillClass: "fill-hf-status-paused",
    strokeClass: "stroke-hf-status-paused",
    hollow: false,
    dashed: false,
  },
  error: {
    fillClass: "fill-hf-status-error",
    strokeClass: "stroke-hf-status-error",
    hollow: false,
    dashed: false,
  },
  offline: {
    fillClass: "fill-hf-status-offline",
    strokeClass: "stroke-hf-status-offline",
    hollow: true,
    dashed: true,
  },
  maintenance: {
    fillClass: "fill-hf-status-maintenance",
    strokeClass: "stroke-hf-status-maintenance",
    hollow: true,
    dashed: false,
  },
};

/** MapMarkers.md: "Error = extra ring in `status-error`" (also for an offline robot whose last state was an error). */
export const mapMarkerErrorRing = "stroke-hf-status-error";

/**
 * MapZones (MapMarkers.md, F-15a): "No-go zone: `map-zone-nogo` fill, dashed
 * `status-error` outline"; "Wall: a dashed `status-error` line, no fill";
 * "Speed zone: `status-guiding` at 12 %, a dashed `status-guiding` outline and
 * its limit" (CLAUDE.md §20.7). The fills are translucent and the dashed
 * outline carries the meaning, with the zone's name and kind in words beside
 * it. The map draws in WebGL and reads the colours through `readMapColours`.
 */
export const mapZoneTone = {
  noGo: { fillClass: "fill-hf-map-zone-nogo", strokeClass: "stroke-hf-status-error" },
  wall: { strokeClass: "stroke-hf-status-error" },
  speed: { fillClass: "fill-hf-status-guiding-zone", strokeClass: "stroke-hf-status-guiding" },
} as const;
