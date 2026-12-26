/**
 * Every colour pair the design-system components use, checked in both themes
 * (F-01, CLAUDE.md §20.9). Names are theme names; `under` is the surface a tint
 * sits on. A pair that fails stops the build and goes to the design-system owner;
 * there are no exemptions for failing pairs. Later components add their pairs here.
 */
export interface ContrastPair {
  group: string;
  fg: string;
  bg: string;
  min: 4.5 | 3;
  under?: string;
}

export const CONTRAST_PAIRS: readonly ContrastPair[] = [
  { group: "Text", fg: "hf-primary", bg: "hf-canvas", min: 4.5 },
  { group: "Text", fg: "hf-primary", bg: "hf-surface", min: 4.5 },
  { group: "Text", fg: "hf-primary", bg: "hf-raised", min: 4.5 },
  { group: "Text", fg: "hf-primary", bg: "hf-overlay", min: 4.5 },
  { group: "Text", fg: "hf-secondary", bg: "hf-canvas", min: 4.5 },
  { group: "Text", fg: "hf-secondary", bg: "hf-surface", min: 4.5 },
  { group: "Text", fg: "hf-secondary", bg: "hf-raised", min: 4.5 },
  { group: "Text", fg: "hf-secondary", bg: "hf-overlay", min: 4.5 },
  { group: "Text", fg: "hf-muted", bg: "hf-canvas", min: 4.5 },
  { group: "Text", fg: "hf-muted", bg: "hf-surface", min: 4.5 },
  { group: "Text", fg: "hf-muted", bg: "hf-raised", min: 4.5 },
  { group: "Text", fg: "hf-muted", bg: "hf-overlay", min: 4.5 },
  { group: "Text", fg: "hf-primary", bg: "hf-accent-soft", min: 4.5 },
  { group: "Links", fg: "hf-accent", bg: "hf-surface", min: 4.5 },
  { group: "Links", fg: "hf-accent", bg: "hf-overlay", min: 4.5 },
  // CaptureCard (F-12): the Download link in a file capture's media panel.
  { group: "Links", fg: "hf-accent", bg: "hf-raised", min: 4.5 },
  { group: "Primary button", fg: "hf-on-accent", bg: "hf-accent", min: 4.5 },
  { group: "Control borders", fg: "hf-control", bg: "hf-surface", min: 3 },
  { group: "Control borders", fg: "hf-control", bg: "hf-raised", min: 3 },
  { group: "Control borders", fg: "hf-control", bg: "hf-overlay", min: 3 },
  { group: "Focus ring", fg: "hf-focus", bg: "hf-canvas", min: 3 },
  { group: "Focus ring", fg: "hf-focus", bg: "hf-surface", min: 3 },
  { group: "Focus ring", fg: "hf-focus", bg: "hf-overlay", min: 3 },
  { group: "Focus ring", fg: "hf-focus", bg: "hf-raised", min: 3 },
  { group: "Field and Notice errors", fg: "hf-status-error", bg: "hf-surface", min: 4.5 },
  { group: "Field and Notice errors", fg: "hf-status-error", bg: "hf-raised", min: 4.5 },
  { group: "Field and Notice errors", fg: "hf-status-error", bg: "hf-overlay", min: 4.5 },
  { group: "Field and Notice errors", fg: "hf-status-error", bg: "hf-raised", min: 3 },
  { group: "Button danger", fg: "hf-status-error", bg: "hf-surface", min: 3 },
  {
    group: "Button danger",
    fg: "hf-status-error",
    bg: "hf-status-error-hover",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-idle-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-idle",
    bg: "hf-status-idle-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-idle-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-idle",
    bg: "hf-status-idle-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-charging-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-charging",
    bg: "hf-status-charging-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-charging-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-charging",
    bg: "hf-status-charging-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-inspecting-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-inspecting",
    bg: "hf-status-inspecting-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-inspecting-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-inspecting",
    bg: "hf-status-inspecting-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-guiding-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-guiding",
    bg: "hf-status-guiding-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-guiding-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-guiding",
    bg: "hf-status-guiding-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-navigating-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-navigating",
    bg: "hf-status-navigating-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-navigating-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-navigating",
    bg: "hf-status-navigating-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-paused-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-paused",
    bg: "hf-status-paused-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-paused-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-paused",
    bg: "hf-status-paused-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-error-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-error",
    bg: "hf-status-error-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-error-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-error",
    bg: "hf-status-error-tint",
    min: 3,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-maintenance-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-status-maintenance",
    bg: "hf-status-maintenance-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "StatusChip",
    fg: "hf-primary",
    bg: "hf-status-maintenance-tint",
    min: 4.5,
    under: "hf-raised",
  },
  {
    group: "StatusChip",
    fg: "hf-status-maintenance",
    bg: "hf-status-maintenance-tint",
    min: 3,
    under: "hf-raised",
  },
  { group: "StatusChip Offline", fg: "hf-status-offline", bg: "hf-surface", min: 3 },
  { group: "StatusChip Offline", fg: "hf-status-offline", bg: "hf-raised", min: 3 },
  { group: "SeverityBadge", fg: "hf-sev-critical", bg: "hf-surface", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-critical", bg: "hf-raised", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-alarm", bg: "hf-surface", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-alarm", bg: "hf-raised", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-warning", bg: "hf-surface", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-warning", bg: "hf-raised", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-info", bg: "hf-surface", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-info", bg: "hf-raised", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-ok", bg: "hf-surface", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-sev-ok", bg: "hf-raised", min: 4.5 },
  { group: "SeverityBadge", fg: "hf-on-accent", bg: "hf-sev-critical", min: 4.5 },
  { group: "SideNav", fg: "hf-accent", bg: "hf-accent-soft", min: 3 },
  { group: "SideNav alarm badge", fg: "hf-sev-alarm", bg: "hf-surface", min: 3 },
  { group: "SideNav alarm badge", fg: "hf-on-accent", bg: "hf-sev-alarm", min: 4.5 },
  // F-10: Telemetry's battery fill and signal bars, on their track (graphics, 3:1).
  { group: "Telemetry battery", fg: "hf-status-charging", bg: "hf-raised", min: 3 },
  { group: "Telemetry battery", fg: "hf-status-paused", bg: "hf-raised", min: 3 },
  { group: "Telemetry battery", fg: "hf-status-error", bg: "hf-raised", min: 3 },
  { group: "Telemetry signal", fg: "hf-secondary", bg: "hf-surface", min: 3 },
  // F-10: ProgressBar's fill on its track.
  { group: "ProgressBar", fg: "hf-accent", bg: "hf-raised", min: 3 },
  // StatusTimeline (F-14b): the moment line on a lane, and neutral span labels.
  { group: "StatusTimeline", fg: "hf-accent", bg: "hf-raised", min: 3 },
  { group: "StatusTimeline", fg: "hf-primary", bg: "hf-surface", min: 4.5 },
  // TimeSlider (F-14b): the typed time on its field.
  { group: "TimeSlider", fg: "hf-primary", bg: "hf-raised", min: 4.5 },
  // F-10: KpiTile's bad delta.
  { group: "KpiTile", fg: "hf-sev-alarm", bg: "hf-surface", min: 4.5 },
  // F-10: StopButton: label on the 14 % tint, border, icon and hold fill.
  {
    group: "StopButton",
    fg: "hf-primary",
    bg: "hf-status-error-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "StopButton",
    fg: "hf-status-error",
    bg: "hf-status-error-tint",
    min: 3,
    under: "hf-surface",
  },
  { group: "StopButton", fg: "hf-status-error", bg: "hf-surface", min: 3 },
  // F-10: RobotCard's alert line (12 % tint), its "+n more", and the selected ring.
  {
    group: "RobotCard alert",
    fg: "hf-primary",
    bg: "hf-sev-critical-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "RobotCard alert",
    fg: "hf-sev-critical",
    bg: "hf-sev-critical-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "RobotCard alert",
    fg: "hf-secondary",
    bg: "hf-sev-critical-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "RobotCard alert",
    fg: "hf-primary",
    bg: "hf-sev-warning-tint",
    min: 4.5,
    under: "hf-surface",
  },
  {
    group: "RobotCard alert",
    fg: "hf-sev-warning",
    bg: "hf-sev-warning-tint",
    min: 3,
    under: "hf-surface",
  },
  {
    group: "RobotCard alert",
    fg: "hf-secondary",
    bg: "hf-sev-warning-tint",
    min: 4.5,
    under: "hf-surface",
  },
  { group: "RobotCard selected", fg: "hf-accent", bg: "hf-canvas", min: 3 },
  { group: "RobotCard model code", fg: "hf-secondary", bg: "hf-raised", min: 4.5 },
  { group: "Tabs", fg: "hf-accent", bg: "hf-surface", min: 3 },
  // F-14a MapMarkers: a robot marker (fill, or the Offline and Maintenance
  // outline), the error ring and the selected ring sit on their map-free halo
  // and next to unknown space; the halo is what meets obstacle cells, where no
  // status colour reaches 3:1 (graphics, 3:1).
  ...(
    [
      "hf-status-idle",
      "hf-status-charging",
      "hf-status-inspecting",
      "hf-status-guiding",
      "hf-status-navigating",
      "hf-status-paused",
      "hf-status-error",
      "hf-status-offline",
      "hf-status-maintenance",
      "hf-accent",
    ] as const
  ).flatMap((fg) =>
    (["hf-map-free", "hf-map-unknown"] as const).map((bg) => ({
      group: "MapMarkers",
      fg,
      bg,
      min: 3 as const,
    })),
  ),
  { group: "MapMarkers halo", fg: "hf-map-free", bg: "hf-map-obstacle", min: 3 },
];

/**
 * Decorative only (CLAUDE.md §20.3): no minimum, so no pair. The coverage guard
 * skips them. F-15a: a zone's translucent fill; its dashed outline (status-error
 * or status-guiding, registered under MapMarkers) and its name carry the meaning.
 */
export const DECORATIVE = ["hf-subtle", "hf-map-zone-nogo", "hf-status-guiding-zone"] as const;
