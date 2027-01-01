/**
 * The dispatch command's bytes and request hash (F-18a design §5), shared by
 * `api` (raw dispatch by file name) and `robot-link` (the command it inserts
 * when a delivery is written), so the two can never drift apart. Server-side
 * only.
 */
import { createHash } from "node:crypto";
import { Command } from "@humanagi/proto";
import { canonicalJson } from "../canonical-json.js";

export interface DispatchCommandInput {
  commandId: string;
  issuedAt: Date;
  ttlMs: number;
  /** The mission file's SHA-256, lowercase hex (R8). */
  revision: string;
  runId: string;
  missionName: string;
}

/** The encoded v1 Command for a dispatch by mission file name. */
export function dispatchCommandBytes(c: DispatchCommandInput): Uint8Array {
  return Command.encode(
    Command.fromPartial({
      commandId: c.commandId,
      issuedAt: c.issuedAt,
      ttlMs: c.ttlMs,
      revision: c.revision,
      dispatch: { runId: c.runId, robotMissionName: c.missionName },
    }),
  ).finish();
}

/**
 * A command's request hash, as `api` stores it in `app.commands.request_hash`:
 * SHA-256 of the canonical JSON of {robotId, verb, ttlMs, revision, params}.
 */
export function commandRequestHash(c: {
  robotId: string;
  verb: string;
  ttlMs: number;
  revision: string;
  params: Record<string, unknown>;
}): Buffer {
  return createHash("sha256").update(canonicalJson(c)).digest();
}

/** The request hash of a dispatch command, with dispatch's own parameters. */
export function dispatchRequestHash(robotId: string, c: DispatchCommandInput): Buffer {
  return commandRequestHash({
    robotId,
    verb: "dispatch",
    ttlMs: c.ttlMs,
    revision: c.revision,
    params: { runId: c.runId, missionName: c.missionName },
  });
}
