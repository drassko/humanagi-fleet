// Every Envelope body F-06 defines stays under 64 KiB at the size bounds of
// packages/proto/README.md, "Size bounds" (F-06 Technical Plan §2).
import { describe, expect, it } from "vitest";
import {
  Activity,
  AckState,
  AgentKind,
  CommandEffect,
  CommandVerb,
  Envelope,
  ErrorReason,
  EventType,
  LinkType,
  MissionResult,
  RejectReason,
  type Command,
  type RobotMissionFile,
} from "./index.js";

const LIMIT = 64 * 1024;
const MAX_UINT64 = 2n ** 64n - 1n;
const MAX_UINT32 = 2 ** 32 - 1;
const AT = new Date("2026-12-16T10:42:00.999Z");

const text = (bytes: number): string => "x".repeat(bytes);
const id = (): string => text(64);
const sha = (): Uint8Array => new Uint8Array(32).fill(0xff);

const file = (): RobotMissionFile => ({ name: text(128), sizeBytes: MAX_UINT64, sha256: sha() });
const allVerbs: CommandVerb[] = [
  CommandVerb.COMMAND_VERB_DISPATCH,
  CommandVerb.COMMAND_VERB_PAUSE,
  CommandVerb.COMMAND_VERB_RESUME,
  CommandVerb.COMMAND_VERB_SKIP_POI,
  CommandVerb.COMMAND_VERB_END_MISSION,
  CommandVerb.COMMAND_VERB_STOP_REQUEST,
  CommandVerb.COMMAND_VERB_RESET,
];

const commandBase = (): Omit<Command, "dispatch"> => ({
  commandId: id(),
  issuedAt: AT,
  ttlMs: MAX_UINT32,
  revision: text(64),
});

const bodies: Record<string, Partial<Envelope>> = {
  hello: {
    hello: {
      agentVersion: text(64),
      agentKind: AgentKind.AGENT_KIND_SIMULATOR,
      navBuild: text(64),
      robotModelCode: text(64),
      supportedCommands: Array.from({ length: 32 }, () => ({
        verb: CommandVerb.COMMAND_VERB_STOP_REQUEST,
        effect: CommandEffect.COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR,
      })),
    },
  },
  state: {
    state: {
      activity: Activity.ACTIVITY_MAINTENANCE,
      runId: id(),
      mission: { robotMission: file() },
      missionResult: MissionResult.MISSION_RESULT_FAILED_FINISH,
      progress: {
        reachedWaypoints: MAX_UINT32,
        totalWaypoints: MAX_UINT32,
        currentNode: -1,
        targetNode: -1,
        graphId: id(),
        mapVersion: MAX_UINT32,
      },
      error: {
        errorId: id(),
        reason: ErrorReason.ERROR_REASON_OTHER,
        message: text(512),
        resetRequired: true,
      },
      battery: { socPercent: 100, charging: true, currentMa: -(2 ** 31) },
      pose: {
        geographic: { latitudeDeg: -89.9, longitudeDeg: -179.9, headingRad: -3.1, accuracyM: 1e9 },
        ageMs: MAX_UINT32,
      },
      allowedCommands: allVerbs,
      paused: true,
      maintenanceActive: true,
      maintenanceReason: text(256),
      manualRun: true,
      ageMs: MAX_UINT32,
      link: { type: LinkType.LINK_TYPE_CELLULAR_5G, signalPercent: MAX_UINT32 },
    },
  },
  pose: {
    pose: {
      mapFrame: { xM: -1e9, yM: -1e9, headingRad: -3.1, mapVersion: MAX_UINT32, confidence: 1 },
      ageMs: MAX_UINT32,
    },
  },
  event: {
    event: {
      eventId: id(),
      type: EventType.EVENT_TYPE_WAYPOINT_SKIPPED,
      runId: id(),
      nodeId: -(2 ** 31),
      nodeName: text(256),
      captureId: id(),
      reason: text(256),
      ageMs: MAX_UINT32,
      fromPreviousBoot: true,
    },
  },
  inventory: { inventory: { files: Array.from({ length: 200 }, file), truncated: true } },
  clockProbe: { clockProbe: { probeT0Ms: MAX_UINT64 } },
  "command (dispatch)": {
    command: { ...commandBase(), dispatch: { runId: id(), robotMissionName: text(128) } },
  },
  "command (skip POI)": {
    command: { ...commandBase(), skipPoi: { poiId: id(), reason: text(256) } },
  },
  "command (stop request)": { command: { ...commandBase(), stopRequest: { reason: text(256) } } },
  "command (reset)": {
    command: { ...commandBase(), reset: { confirmedByPersonId: id(), confirmedAt: AT } },
  },
  ack: {
    ack: {
      commandId: id(),
      state: AckState.ACK_STATE_REJECTED,
      rejectReason: RejectReason.REJECT_REASON_ROBOT_ERROR,
      detail: text(512),
      runId: id(),
      missionResult: MissionResult.MISSION_RESULT_FAILED_FINISH,
    },
  },
  clockSample: { clockSample: { echoT0Ms: MAX_UINT64, issuedAt: AT } },
};

describe("Envelope size bounds", () => {
  it.each(Object.entries(bodies))("%s at its bounds stays under 64 KiB", (_name, body) => {
    const envelope = Envelope.fromPartial({
      messageId: id(),
      robotId: id(),
      tenantId: id(),
      seq: MAX_UINT64,
      sentAt: AT,
      schema: text(64),
      ...body,
    });
    const size = Envelope.encode(envelope).finish().length;
    expect(size).toBeLessThan(LIMIT);
  });

  it("the 200-file inventory is the largest body and still leaves room", () => {
    const size = Envelope.encode(
      Envelope.fromPartial({ messageId: id(), ...bodies["inventory"] }),
    ).finish().length;
    expect(size).toBeGreaterThan(30_000);
    expect(size).toBeLessThan(LIMIT);
  });
});
