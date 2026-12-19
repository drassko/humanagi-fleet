// One filled example of every humanagi.robot.v1 message, for the round-trip
// and size tests (F-06). All values are synthetic (CLAUDE.md §5.2).
import { readFileSync } from "node:fs";
import {
  Activity,
  AckState,
  Battery,
  LinkInfo,
  LinkType,
  ChunkAck,
  ChunkRejectReason,
  ChunkState,
  Chunk,
  ClockProbe,
  ClockSample,
  Command,
  CommandAck,
  CommandCapability,
  CommandEffect,
  CommandVerb,
  DispatchCommand,
  EndMissionCommand,
  Envelope,
  ErrorInfo,
  ErrorReason,
  Event,
  EventType,
  GeoPosition,
  Hello,
  MapFramePosition,
  MissionInventory,
  MissionProgress,
  MissionRef,
  MissionResult,
  PauseCommand,
  Pose,
  RejectReason,
  ResetCommand,
  ResolveRequest,
  ResolveResult,
  ResumeCommand,
  Route,
  RouteDeviation,
  RoutePatch,
  RouteVersionRef,
  RobotMissionFile,
  SkipPoiCommand,
  StateSnapshot,
  StopRequestCommand,
  UnknownPosition,
} from "./index.js";

/** The parts of a generated message object the tests use. */
export interface Codec<T> {
  encode(message: T): { finish(): Uint8Array };
  decode(input: Uint8Array): T;
  fromJSON(object: unknown): T;
  toJSON(message: T): unknown;
}

export interface Example {
  codec: Codec<unknown>;
  value: unknown;
}

function example<T>(codec: Codec<T>, value: T): Example {
  return { codec, value };
}

export const HELLO_ENVELOPE_JSON = new URL(
  "../fixtures/synthetic/hello-envelope.json",
  import.meta.url,
);
/** A StateSnapshot encoded before LinkInfo (field 15) existed (F-08). */
export const STATE_WITHOUT_LINK_BIN = new URL(
  "../fixtures/synthetic/state-snapshot-v1-without-link.bin",
  import.meta.url,
);
export const HELLO_ENVELOPE_BIN = new URL(
  "../fixtures/synthetic/hello-envelope.bin",
  import.meta.url,
);

/** The shared fixture: one whole Envelope carrying a Hello. */
export function helloEnvelope(): Envelope {
  return Envelope.fromJSON(JSON.parse(readFileSync(HELLO_ENVELOPE_JSON, "utf8")));
}

const SHA256 = new Uint8Array(32).map((_, i) => i);
const RUN_ID = "4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a";
const AT = new Date("2026-12-16T10:42:00.250Z");

const hello = (): Hello => {
  const value = helloEnvelope().hello;
  if (!value) throw new Error("hello-envelope.json carries no hello");
  return value;
};

const missionFile: RobotMissionFile = { name: "route-a.json", sizeBytes: 2048n, sha256: SHA256 };
const mapFrame: MapFramePosition = {
  xM: 12.5,
  yM: -3.25,
  headingRad: 1.5,
  mapVersion: 3,
  confidence: 0.75,
};
const geographic: GeoPosition = {
  latitudeDeg: 41.9981,
  longitudeDeg: 21.4254,
  headingRad: 0.5,
  accuracyM: 2.5,
};
const pose: Pose = { mapFrame, ageMs: 0 };
const progress: MissionProgress = {
  reachedWaypoints: 3,
  totalWaypoints: 9,
  currentNode: 7,
  targetNode: 8,
  graphId: "graph-1",
  mapVersion: 3,
};
const errorInfo: ErrorInfo = {
  errorId: "1e2d3c4b-5a69-4788-9a0b-c1d2e3f4a5b6",
  reason: ErrorReason.ERROR_REASON_STOP_REQUEST,
  message: "Stop request from the platform",
  resetRequired: true,
};
const battery: Battery = { socPercent: 64, charging: false, currentMa: -1200 };
const missionRef: MissionRef = { robotMission: missionFile };
const state: StateSnapshot = {
  activity: Activity.ACTIVITY_ERROR,
  runId: RUN_ID,
  mission: missionRef,
  missionResult: MissionResult.MISSION_RESULT_UNSPECIFIED,
  progress,
  error: errorInfo,
  battery,
  pose,
  allowedCommands: [CommandVerb.COMMAND_VERB_RESET],
  paused: false,
  maintenanceActive: false,
  maintenanceReason: "",
  manualRun: false,
  ageMs: 0,
  link: { type: LinkType.LINK_TYPE_WIFI, signalPercent: 80 },
};
const event: Event = {
  eventId: "2f3e4d5c-6b7a-4980-8b1c-2d3e4f5a6b7c",
  type: EventType.EVENT_TYPE_WAYPOINT_SKIPPED,
  runId: RUN_ID,
  nodeId: 7,
  nodeName: "Pump P-101",
  captureId: "",
  reason: "Blocked for more than 20 s",
  ageMs: 1500,
  fromPreviousBoot: false,
};
const inventory: MissionInventory = { files: [missionFile], truncated: false };
const dispatch: DispatchCommand = { runId: RUN_ID, robotMissionName: "route-a.json" };
const command: Command = {
  commandId: "3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d",
  issuedAt: AT,
  ttlMs: 30_000,
  revision: Buffer.from(SHA256).toString("hex"),
  dispatch,
};
const ack: CommandAck = {
  commandId: command.commandId,
  state: AckState.ACK_STATE_COMPLETED,
  rejectReason: RejectReason.REJECT_REASON_UNSPECIFIED,
  detail: "",
  runId: RUN_ID,
  missionResult: MissionResult.MISSION_RESULT_DONE_CHARGING,
};
const clockProbe: ClockProbe = { probeT0Ms: 1_000n };
const clockSample: ClockSample = { echoT0Ms: 1_000n, issuedAt: AT };

/** Every message, keyed by its protobuf name. */
export const EXAMPLES: Record<string, Example> = {
  // common.proto has enums only.
  Envelope: example(Envelope, helloEnvelope()),
  Hello: example(Hello, hello()),
  CommandCapability: example(CommandCapability, {
    verb: CommandVerb.COMMAND_VERB_STOP_REQUEST,
    effect: CommandEffect.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR,
  }),
  StateSnapshot: example(StateSnapshot, state),
  MissionRef: example(MissionRef, missionRef),
  MissionProgress: example(MissionProgress, progress),
  ErrorInfo: example(ErrorInfo, errorInfo),
  Battery: example(Battery, battery),
  LinkInfo: example(LinkInfo, { type: LinkType.LINK_TYPE_CELLULAR_4G, signalPercent: 55 }),
  Pose: example(Pose, pose),
  MapFramePosition: example(MapFramePosition, mapFrame),
  GeoPosition: example(GeoPosition, geographic),
  UnknownPosition: example(UnknownPosition, {}),
  Event: example(Event, event),
  MissionInventory: example(MissionInventory, inventory),
  RobotMissionFile: example(RobotMissionFile, missionFile),
  Command: example(Command, command),
  DispatchCommand: example(DispatchCommand, dispatch),
  PauseCommand: example(PauseCommand, {}),
  ResumeCommand: example(ResumeCommand, {}),
  SkipPoiCommand: example(SkipPoiCommand, { poiId: "poi-7", reason: "Area closed" }),
  EndMissionCommand: example(EndMissionCommand, {}),
  StopRequestCommand: example(StopRequestCommand, { reason: "Operator request" }),
  ResetCommand: example(ResetCommand, {
    confirmedByPersonId: "5b6c7d8e-9f0a-4b1c-8d2e-3f4a5b6c7d8e",
    confirmedAt: AT,
  }),
  CommandAck: example(CommandAck, ack),
  ClockProbe: example(ClockProbe, clockProbe),
  ClockSample: example(ClockSample, clockSample),
  Route: example(Route, {}),
  RouteVersionRef: example(RouteVersionRef, {}),
  RoutePatch: example(RoutePatch, {}),
  RouteDeviation: example(RouteDeviation, {}),
  ResolveRequest: example(ResolveRequest, {}),
  ResolveResult: example(ResolveResult, {}),
  Chunk: example(Chunk, {
    runId: RUN_ID,
    fileId: "file-1",
    index: 4,
    data: new Uint8Array([1, 2, 3, 4]),
    sha256: SHA256,
    last: true,
    fileSha256: SHA256,
    fileSize: 4_194_308n,
  }),
  ChunkAck: example(ChunkAck, {
    fileId: "file-1",
    index: 4,
    state: ChunkState.CHUNK_STATE_REJECTED,
    rejectReason: ChunkRejectReason.CHUNK_REJECT_REASON_FILE_SHA256_CONFLICT,
  }),
};

/**
 * One ChunkAck per reject reason added by F-12 (additive within v1). EXAMPLES
 * stays one per message; these are checked by name and number in
 * roundtrip.test.ts.
 */
export const CHUNK_ACK_REASON_EXAMPLES: readonly {
  name: string;
  number: number;
  value: ChunkAck;
}[] = [
  ["CHUNK_REJECT_REASON_MANIFEST_INVALID", 8],
  ["CHUNK_REJECT_REASON_MANIFEST_CONFLICT", 9],
  ["CHUNK_REJECT_REASON_NOT_LISTED", 10],
  ["CHUNK_REJECT_REASON_SENSOR_NOT_ATTACHED", 11],
].map(([name, number]) => ({
  name: name as string,
  number: number as number,
  value: {
    fileId: "manifest.3fa9c2d1e0b4a7f6",
    index: 0,
    state: ChunkState.CHUNK_STATE_REJECTED,
    rejectReason: number as ChunkRejectReason,
  },
}));
