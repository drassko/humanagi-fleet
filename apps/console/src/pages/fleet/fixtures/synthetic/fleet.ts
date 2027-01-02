// Synthetic: invented robots, sites and people for the fleet pages' component tests (CLAUDE.md §5.2). Not real data.
//
// Rows in the shape GET /v1/fleet answers (F-10 Technical Plan §3.1), one per
// robot status, plus the cases the tests need: never connected, a lease that
// has run out, and an expired stop request on a robot back online. Times are
// relative to SERVER_TIME.

export const SERVER_TIME = "2026-12-18T10:00:00.000Z";
const at = (secondsBefore: number): string =>
  new Date(Date.parse(SERVER_TIME) - secondsBefore * 1000).toISOString();
const until = (secondsAfter: number): string =>
  new Date(Date.parse(SERVER_TIME) + secondsAfter * 1000).toISOString();

export const SITE_NORTH = "5e000000-0000-4000-8000-0000000000a1";
export const SITE_HQ = "5e000000-0000-4000-8000-0000000000a2";
export const FLEET_SITES = [
  { id: SITE_HQ, name: "HQ (synthetic)" },
  { id: SITE_NORTH, name: "Plant North (synthetic)" },
];

const SIM_VERBS = [
  { verb: "dispatch", effect: "starts_run" },
  { verb: "end_mission", effect: "returns_to_mission_home" },
  { verb: "pause", effect: "pauses_run" },
  { verb: "reset", effect: "clears_error" },
  { verb: "resume", effect: "resumes_run" },
  { verb: "skip_poi", effect: "skips_poi" },
  { verb: "stop_request", effect: "halts_and_latches_error" },
];

const RUN = "3f000000-0000-4000-8000-0000000000c1";

/** A connected, idle robot; each fixture overrides what differs. */
function row(n: number, over: Record<string, unknown>) {
  return {
    id: `0b000000-0000-4000-8000-0000000000${n.toString(16).padStart(2, "0")}`,
    name: `Q-${String(n).padStart(2, "0")}`,
    siteId: SITE_NORTH,
    role: "inspection",
    model: { code: "A2-W", name: "Unitree A2-W" },
    connected: true,
    onlineUntil: until(40),
    connectedAt: at(3600),
    stateChangedAt: at(5),
    supportedCommands: SIM_VERBS,
    allowedCommands: ["dispatch", "stop_request"],
    errorReason: null,
    errorResetRequired: null,
    maintenanceReason: null,
    charging: false,
    missionName: null,
    progress: null,
    lastSeenAt: at(2),
    activity: "idle",
    paused: false,
    runId: null,
    manualRun: false,
    errorId: null,
    errorSince: null,
    batteryPercent: 80,
    link: { type: "wifi", signalPercent: 80 },
    latestStop: null,
    ...over,
  };
}

/** One robot per status (CLAUDE.md §20.4), and the special cases. */
export const FLEET_ROBOTS = [
  row(1, {}),
  row(2, {
    activity: "charging",
    charging: true,
    batteryPercent: 41,
    allowedCommands: ["stop_request"],
  }),
  row(3, {
    activity: "inspecting",
    runId: RUN,
    manualRun: true,
    missionName: "example-mission.json",
    progress: { reached: 4, total: 9, unit: "waypoint" },
    allowedCommands: ["end_mission", "pause", "skip_poi", "stop_request"],
  }),
  row(4, {
    name: "H-04",
    role: "guide",
    model: { code: "G1", name: "Unitree G1" },
    activity: "guiding",
    runId: "3f000000-0000-4000-8000-0000000000c4",
    missionName: "reception-tour.json",
    progress: { reached: 2, total: 5, unit: "waypoint" },
    allowedCommands: ["end_mission", "pause", "skip_poi", "stop_request"],
  }),
  row(5, { activity: "navigating", allowedCommands: ["stop_request"] }),
  row(6, {
    activity: "paused",
    paused: true,
    runId: "3f000000-0000-4000-8000-0000000000c6",
    missionName: "example-mission.json",
    progress: { reached: 1, total: 3, unit: "waypoint" },
    allowedCommands: ["end_mission", "resume", "stop_request"],
  }),
  row(7, {
    activity: "error",
    errorId: "e-7",
    errorSince: at(120),
    errorReason: "position_lost",
    errorResetRequired: true,
    allowedCommands: ["reset", "stop_request"],
    batteryPercent: 12,
  }),
  row(8, {
    siteId: SITE_HQ,
    connected: false,
    onlineUntil: null,
    connectedAt: null,
    stateChangedAt: null,
    lastSeenAt: null,
    activity: null,
    supportedCommands: null,
    allowedCommands: null,
    batteryPercent: null,
    charging: null,
    link: { type: null, signalPercent: null },
  }),
  row(9, {
    name: "H-09",
    role: "guide",
    model: { code: "G1", name: "Unitree G1" },
    siteId: SITE_HQ,
    activity: "maintenance",
    maintenanceReason: "Arm joint calibration",
    allowedCommands: ["stop_request"],
  }),
  // Connected, but its lease ran out 30 s ago: shown Offline.
  row(10, { onlineUntil: at(30), lastSeenAt: at(90) }),
  // Back online, still inspecting after its stop request expired: the "send a new stop" prompt.
  row(11, {
    activity: "inspecting",
    runId: "3f000000-0000-4000-8000-0000000000cb",
    missionName: "example-mission.json",
    progress: { reached: 2, total: 9, unit: "waypoint" },
    connectedAt: at(20),
    stateChangedAt: at(10),
    allowedCommands: ["end_mission", "pause", "skip_poi", "stop_request"],
    latestStop: {
      commandId: "c0000000-0000-4000-8000-0000000000b1",
      state: "expired",
      issuedAt: at(120),
      expiresAt: at(90),
      issuedBy: "Olga Operator (synthetic)",
    },
  }),
];

export const FLEET_RESPONSE = {
  serverTime: SERVER_TIME,
  sites: FLEET_SITES,
  robots: FLEET_ROBOTS,
  truncated: false,
};
