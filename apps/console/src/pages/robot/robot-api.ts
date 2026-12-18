/**
 * The state read as screen 02 calls it (F-08 §8, F-10 Technical Plan §3.2):
 * presence v2, the server's clock and the latest command per verb F-10 offers.
 */
import { useQuery } from "@tanstack/react-query";
import { robotStateKey } from "../../shell/LiveProvider";
import type { FleetRobot } from "../fleet/fleet-api";
import { call } from "../people-api";

export interface Command {
  commandId: string;
  robotId: string;
  verb: string;
  state: "queued" | "accepted" | "rejected" | "completed" | "expired";
  revision: string;
  ttlMs: number;
  issuedAt: string;
  expiresAt: string;
  rejectReason: string | null;
  missionResult: string | null;
  answeredAt: string | null;
  /** The issuer's display name; null when they are no longer a member. */
  issuedBy: string | null;
}

export type RobotState = Omit<
  FleetRobot,
  "id" | "name" | "siteId" | "role" | "model" | "latestStop"
> & {
  serverTime: string;
  online: boolean;
  missionResult: string | null;
  /** The robot's own text; shown as plain text. */
  errorMessage: string | null;
  latestCommands: {
    stopRequest: Command | null;
    endMission: Command | null;
    reset: Command | null;
  };
};

/** The body of `POST …/commands` for the verbs F-10 offers (F-08 §7). */
export interface CommandRequest {
  commandId: string;
  verb: "end_mission" | "stop_request" | "reset";
  ttlMs: number;
  revision?: string;
  stopRequest?: { reason: string };
  reset?: { areaConfirmedSafe: true };
}

export const robotApi = {
  state: (siteId: string, robotId: string) =>
    call<RobotState>(`/v1/sites/${siteId}/robots/${robotId}/state`),
  /** 202 queued, or 200 with the stored command for a repeat of the same command ID. */
  command: (siteId: string, robotId: string, body: CommandRequest) =>
    call<Command>(`/v1/sites/${siteId}/robots/${robotId}/commands`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
};

/** The robot's state read; refreshed by its live events (["robot-state", id]). */
export function useRobotState(siteId: string | undefined, robotId: string) {
  return useQuery({
    queryKey: robotStateKey(robotId),
    queryFn: () => robotApi.state(siteId ?? "", robotId),
    enabled: siteId !== undefined,
  });
}
