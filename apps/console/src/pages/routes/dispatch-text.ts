/**
 * The sentences of a dispatch (F-18a design §6, §7): each refusal names the
 * object and the problem, says what to do and who can do it; each reason a run
 * failed reads as one sentence. Object first (CLAUDE.md §20.8).
 */
import type { DispatchRefusal } from "./routes-api";

export interface RefusalContext {
  /** The robot's display name, "Q-07". */
  robot: string;
  /** The robot's model code, "GO2-W". */
  robotModel: string | null;
  /** The model the route was planned for, "A2-W". */
  routeModel: string;
  /** The route version number (r3). */
  routeVersion: number;
  /** The site's current map version, when known. */
  mapVersion: number | null;
}

/** A POI's name from the server's detail (`POI "Pump P-101" …`), else "a POI". */
function poiOf(detail: string): string {
  const m = /POI "([^"]+)"/.exec(detail);
  return m?.[1] === undefined ? "a POI" : `POI "${m[1]}"`;
}

const versionText = (n: number | null): string =>
  n === null ? "the current map version" : `map version v${n}`;

/** One refusal as the dialog shows it (§7's table). */
export function refusalText(r: DispatchRefusal, c: RefusalContext): string {
  const rv = `r${c.routeVersion}`;
  const mv = versionText(c.mapVersion);
  const Mv = c.mapVersion === null ? "The current map version" : `Map version v${c.mapVersion}`;
  switch (r.code) {
    case "robot_not_in_site":
      return `${c.robot} is not in this site. Pick a robot of this site.`;
    case "robot_retired":
      return `${c.robot} is retired. Pick another robot.`;
    case "robot_offline":
      return `${c.robot} is offline. Dispatch when it reconnects.`;
    case "robot_software":
      return `${c.robot}'s robot software is too old for dispatch from the route planner. A technician needs to update the shim on ${c.robot}.`;
    case "no_signing_key":
      return `${c.robot} does not hold the platform's signing key. A tenant admin needs to re-enroll ${c.robot}.`;
    case "model_mismatch":
      return `This route was planned for ${c.routeModel} robots; ${c.robot} is a ${c.robotModel ?? "different model"}. Pick an ${c.routeModel} robot.`;
    case "no_kit":
      return `${c.robot} has no sensor kit attached. A tenant admin or site manager can attach one on ${c.robot}'s page.`;
    case "run_active":
      return `${c.robot} is already on a run. Dispatch when that run ends.`;
    case "no_map":
      return "This route's map has no published version. A site manager or tenant admin needs to publish one.";
    case "map_replaced":
      return "This route's map was replaced. Site managers and tenant admins can plan the route again on the new map.";
    case "needs_replan":
      return `${rv} needs a re-plan on ${mv}. Site managers and tenant admins can re-plan it.`;
    case "evaluating":
      return `Checking ${rv} against ${mv}. Try again in a moment.`;
    case "tables_building":
      return `${Mv}'s travel tables are still being built. Try again in a few minutes.`;
    case "tables_too_large":
      return `${Mv} is too large to plan on. Contact a tenant admin.`;
    case "no_point_cloud":
      return `${c.robot} does not list this map's point cloud. A technician needs to check the maps on ${c.robot}.`;
    case "node_missing":
      return r.stop === undefined
        ? `The mission cannot be built: node ${r.nodeId ?? "?"} is not in ${mv}. Site managers and tenant admins can re-plan ${rv}.`
        : `The mission cannot be built: stop ${r.stop} uses node ${r.nodeId ?? "?"}, which ${mv} does not have. Site managers and tenant admins can re-plan ${rv}.`;
    case "aim_out_of_range":
      return `The mission cannot be built: ${poiOf(r.detail)} aims the gimbal outside ${c.robot}'s limits. A site manager needs to change the POI's aim.`;
    case "aim_unsupported":
      return `The mission cannot be built: ${poiOf(r.detail)} needs a body tilt, which ${c.robotModel ?? "this"} robots cannot do. Pick an A2-W robot.`;
    case "aim_unknown_model":
      return `The mission cannot be built: ${poiOf(r.detail)} has an aim, and ${c.robotModel ?? "this"} robots have no aim conversion yet. Pick an A2-W robot.`;
    case "slot_unsupported":
      return `The mission cannot be built: ${poiOf(r.detail)} captures with a sensor ${c.robot}'s kit cannot use in today's mission format. A site manager needs to change the POI's aim.`;
    case "tables_failed":
      return `${Mv}'s travel tables could not be built. Contact a tenant admin.`;
    case "graph_mismatch":
      return `${Mv}'s route graph could not be regenerated as published. Contact a tenant admin.`;
    case "signing_unavailable":
      return "Dispatch is unavailable: the platform's signing key is not installed. Contact your administrator.";
    default:
      return r.detail;
  }
}

const DELIVERY: Record<string, string> = {
  bad_signature: "the robot could not verify the platform's signature on the files",
  unknown_key: "the robot does not hold the key the files were signed with",
  wrong_robot: "the files were addressed to another robot",
  hash_mismatch: "a file the robot fetched did not match what was sent",
  fetch_failed: "the robot could not fetch the files",
  write_failed: "the robot could not write the files",
  no_space: "the robot has no space for the files",
  too_large: "the files are larger than the robot accepts",
};

const RESULT: Record<string, string> = {
  failed_prepare: "the robot could not prepare the mission",
  failed_relocate: "the robot could not locate itself on the map",
  failed_navigation: "the robot could not navigate the route",
  failed_finish: "the robot could not finish the mission",
};

/** Why a run ended failed or aborted, as one sentence (§6's vocabulary). */
export function runReasonText(reason: string | null, robot = "The robot"): string {
  if (reason === null) return "";
  if (reason.startsWith("delivery_rejected_")) {
    const why = DELIVERY[reason.slice("delivery_rejected_".length)];
    return `${robot} refused the files: ${why ?? reason.slice("delivery_rejected_".length).replaceAll("_", " ")}. Dispatch again; files already on the robot are not fetched again.`;
  }
  if (reason === "delivery_expired") {
    return `${robot} did not take the files in time. Dispatch again when it is online.`;
  }
  if (reason === "command_expired") {
    return `${robot} did not answer the dispatch in time. Dispatch again when it is online.`;
  }
  if (reason.startsWith("command_rejected_")) {
    return `${robot} refused the dispatch (${reason.slice("command_rejected_".length).replaceAll("_", " ")}).`;
  }
  if (reason === "robot_idle") return `${robot} is idle and not on this run.`;
  if (reason === "robot_on_other_run") return `${robot} is on another run.`;
  if (reason === "robot_retired") return `${robot} was retired.`;
  if (reason === "cancelled") return "The mission was cancelled on the robot.";
  const result = RESULT[reason];
  if (result !== undefined) return `The mission failed: ${result}.`;
  return reason.replaceAll("_", " ");
}

/** A run's mission status as a word. */
export const MISSION_STATUS_TEXT: Record<string, string> = {
  dispatched: "Dispatched",
  running: "Running",
  paused: "Paused",
  completed: "Completed",
  aborted: "Aborted",
  failed: "Failed",
};

/** A delivery's state as words. */
export const DELIVERY_STATE_TEXT: Record<string, string> = {
  offered: "Offered, waiting for the robot",
  written: "On the robot",
  rejected: "Refused by the robot",
  expired: "Not taken in time",
};
