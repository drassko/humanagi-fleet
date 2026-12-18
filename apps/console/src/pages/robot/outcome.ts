/**
 * What a command's outcome says (F-10, Technical Plan §5).
 * - The server-state table: from the latest command of the verb in the state
 *   read, the same for every viewer and after a reload.
 * - The sending tab's banner: results only the tab that sent the request has
 *   (503, 429, a network error); Retry repeats the same command ID.
 */
import type { OfferedVerb } from "./command-bar";
import type { Command } from "./robot-api";

const VERB_NOUN: Record<OfferedVerb, string> = {
  end_mission: "end mission",
  reset: "reset",
  stop_request: "stop",
};
const VERB_TITLE: Record<OfferedVerb, string> = {
  end_mission: "End mission",
  reset: "Reset",
  stop_request: "Stop request",
};

const REJECT_REASON: Record<string, string> = {
  expired: "the request arrived too late",
  unsupported: "it does not support this command",
  not_allowed_in_state: "not allowed in its current state",
  revision_mismatch: "the mission or error has changed",
  unknown_mission: "unknown mission",
  invalid: "the request was not valid",
  robot_error: "it could not carry it out",
  unspecified: "no reason given",
};

export interface Outcome {
  text: string;
  /** Expired stop requests offer a new one. */
  sendNewStop?: boolean;
}

/** The server-state table: one line per command state. */
export function serverOutcome(
  verb: OfferedVerb,
  command: Pick<Command, "state" | "rejectReason" | "expiresAt">,
  robotName: string,
  context: { online: boolean; errorReasonText: string; time: (iso: string) => string },
): Outcome {
  switch (command.state) {
    case "queued":
      return {
        text: context.online
          ? `Sent · waiting for ${robotName}`
          : `Waiting for ${robotName} · expires ${context.time(command.expiresAt)}`,
      };
    case "accepted":
      return { text: `Accepted by ${robotName}` };
    case "completed":
      return {
        text:
          verb === "stop_request"
            ? `Stopped · ${robotName} holds an error until someone resets it`
            : "Done",
      };
    case "rejected":
      return {
        text:
          verb === "reset" && command.rejectReason === "revision_mismatch"
            ? `A different error is now latched: ${context.errorReasonText}`
            : `${robotName} refused: ${REJECT_REASON[command.rejectReason ?? "unspecified"] ?? REJECT_REASON["unspecified"] ?? ""}`,
      };
    case "expired":
      return {
        text: `Not confirmed: ${robotName} did not receive the ${VERB_NOUN[verb]}`,
        ...(verb === "stop_request" ? { sendNewStop: true } : {}),
      };
  }
}

/** not-sent: 503; rate-limited: 429; refused: another answer from the API; unsure: no answer. */
export type SendFailure = "not-sent" | "rate-limited" | "refused" | "unsure";

/** The sending tab's banner (Technical Plan §5). */
export function sendFailureText(
  verb: OfferedVerb,
  failure: SendFailure,
): {
  title: string;
  retry: boolean;
} {
  switch (failure) {
    case "not-sent":
      return { title: `${VERB_TITLE[verb]} not sent`, retry: true };
    case "rate-limited":
      return { title: "Too many commands from this session. Wait a minute.", retry: false };
    case "refused":
      return { title: `${VERB_TITLE[verb]} not sent: the server refused it`, retry: false };
    case "unsure":
      return { title: "Not sure the request arrived", retry: true };
  }
}

/** Which banner a failed send gets: 503 not sent, 429 rate-limited, another answer refused, none unsure. */
export function failureOf(err: unknown): SendFailure {
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 503) return "not-sent";
  if (status === 429) return "rate-limited";
  if (typeof status === "number") return "refused";
  return "unsure";
}
