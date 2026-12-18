/**
 * The command bar's gates (F-10, Technical Plan §5), in order:
 * 1. the person holds robots.command at the robot's site: else no bar;
 * 2. the verb is one F-10 offers (end mission, stop request, reset): else hidden;
 * 3. the robot supports it (Hello; unknown counts as supported): else hidden;
 * 4. the robot allows it now: else disabled, with the reason.
 * Stop is the exception to 3 and 4: always shown and enabled for holders of
 * robots.command; a refusal appears as its outcome.
 */
import { canAtSite, type Grant } from "@humanagi/shared/access";

export type OfferedVerb = "end_mission" | "stop_request" | "reset";
export const OFFERED_VERBS: readonly OfferedVerb[] = ["end_mission", "reset", "stop_request"];

/** Command lifetimes the console sends: 30 s for Stop, 10 s for End mission and Reset. */
export const TTL_MS: Record<OfferedVerb, number> = {
  end_mission: 10_000,
  reset: 10_000,
  stop_request: 30_000,
};

export interface GateInput {
  siteId: string;
  supportedCommands: { verb: string; effect: string | null }[] | null;
  allowedCommands: string[] | null;
  online: boolean;
  activity: string | null;
  runId: string | null;
  errorId: string | null;
}

export interface VerbGate {
  verb: OfferedVerb;
  /** The button's label (End mission from its declared effect). */
  label: string;
  /** Set when the verb is shown but cannot be sent now. */
  disabledReason?: string;
}

const ACTIVITY_WORD: Record<string, string> = {
  idle: "idle",
  charging: "charging",
  inspecting: "inspecting",
  guiding: "guiding",
  navigating: "navigating",
  paused: "paused",
  error: "in error",
  maintenance: "in maintenance",
};

/** End mission's label from the effect the robot declares (Goal 4). */
export function endMissionLabel(supported: GateInput["supportedCommands"]): string {
  const effect = supported?.find((c) => c.verb === "end_mission")?.effect;
  return effect === "returns_to_mission_home" ? "Return to mission home" : "End mission";
}

/** Stop's warning line from its declared effect; undefined when the robot declares none. */
export function stopEffectLine(
  robotName: string,
  supported: GateInput["supportedCommands"],
): string | undefined {
  const effect = supported?.find((c) => c.verb === "stop_request")?.effect;
  return effect === "halts_and_latches_error"
    ? `${robotName} will hold an error until someone resets it.`
    : undefined;
}

/** The disabled reason of a shown verb, or undefined when it can be sent (Technical Plan §5). */
function disabledReason(verb: OfferedVerb, r: GateInput): string | undefined {
  if (verb === "stop_request") return undefined;
  // While offline, the stored allowed list is ignored.
  if (!r.online) return "Robot offline";
  if (verb === "end_mission" && r.runId === null) return "No mission running";
  if (verb === "reset" && r.errorId === null) return "No error to reset";
  if (r.allowedCommands !== null && !r.allowedCommands.includes(verb)) {
    return `Not allowed while ${ACTIVITY_WORD[r.activity ?? ""] ?? "in this state"}`;
  }
  return undefined;
}

/**
 * The verbs to show, in bar order (End mission, Reset, then Stop at the end),
 * or null when the person may not command the robot (no bar at all).
 */
export function commandBar(grants: readonly Grant[], r: GateInput): VerbGate[] | null {
  if (!canAtSite(grants, "robots.command", r.siteId)) return null;
  const supports = (verb: OfferedVerb) =>
    verb === "stop_request" ||
    r.supportedCommands === null ||
    r.supportedCommands.some((c) => c.verb === verb);
  return OFFERED_VERBS.filter(supports).map((verb) => {
    const reason = disabledReason(verb, r);
    return {
      verb,
      label:
        verb === "end_mission"
          ? endMissionLabel(r.supportedCommands)
          : verb === "reset"
            ? "Reset"
            : "Stop",
      ...(reason === undefined ? {} : { disabledReason: reason }),
    };
  });
}

/** The revision each verb names (F-08 §7): none for Stop, the run for End mission, the error for Reset. */
export function revisionOf(
  verb: OfferedVerb,
  r: Pick<GateInput, "runId" | "errorId">,
): string | undefined {
  if (verb === "end_mission") return r.runId ?? undefined;
  if (verb === "reset") return r.errorId ?? undefined;
  return undefined;
}
