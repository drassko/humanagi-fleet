/**
 * Commands to a robot (F-08 §7; rules 3, 4, 7, 16). `robots.command` at the
 * robot's site queues a command; `fleet.view` reads commands.
 *
 * Queueing follows F-05 §6: one transaction writes the audit `requested` row,
 * the command row (with that row's sequence number, through q.afterAudit) and
 * the `robot.command.queued` wake-up for robot-link. If it fails, nothing was
 * stored and the answer is 503 command-not-queued; a repeat with the same
 * command ID and request returns the stored command. robot-link delivers the
 * command and writes the robot's answers.
 *
 * F-10 (Technical Plan §6): a reset's `requested` row also carries the reason
 * and time of the error it names, read from presence in the same transaction,
 * so the audit record holds what was latched, not what a browser showed.
 */
import { createHash } from "node:crypto";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { Command } from "@humanagi/proto";
import type { LiveBus } from "@humanagi/shared/live";
import type { Static } from "typebox";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Query } from "../db/index.js";
import { CommitOutcomeUnknown, isRetryableDbError } from "../db/errors.js";
import { hashSessionId, SESSION_COOKIE } from "../auth/session.js";
import { ProblemError } from "../plugins/problem.js";
import { COLUMNS, robotAtSite, toCommand, type CommandRow } from "../robots/store.js";
import { decodeCursor, encodeCursor } from "./cursor.js";
import {
  CommandBody,
  CommandListSchema,
  CommandParams,
  CommandSchema,
  RobotParams,
} from "./robot-schemas.js";
import { DEFAULT_LIMIT, PageQuery } from "./schemas.js";

export interface CommandRouteOptions {
  bus: LiveBus;
  now: () => Date;
  /** Command requests per client address per minute. */
  ratePerMin?: number;
}

type Body = Static<typeof CommandBody>;
type Verb = Body["verb"];

const command = { name: "robots.command" as const, level: "site" as const, siteParam: "siteId" };
const view = { name: "fleet.view" as const, level: "site" as const, siteParam: "siteId" };

const DEFAULT_TTL_MS = 10_000;
const DISPATCH_TTL_MS = 30_000;
/** The verbs whose revision is the run ID (README "Revisions"). */
const RUN_SCOPED = new Set<Verb>(["pause", "resume", "skip_poi", "end_mission"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The verb's own parameters, and nothing else: one shape per verb. */
function verbParams(b: Body): Record<string, unknown> {
  const given = {
    dispatch: b.dispatch,
    skipPoi: b.skipPoi,
    stopRequest: b.stopRequest,
    reset: b.reset,
  };
  const own: Record<Verb, keyof typeof given | undefined> = {
    dispatch: "dispatch",
    pause: undefined,
    resume: undefined,
    skip_poi: "skipPoi",
    end_mission: undefined,
    stop_request: "stopRequest",
    reset: "reset",
  };
  for (const [key, value] of Object.entries(given)) {
    if (value !== undefined && key !== own[b.verb]) {
      throw new ProblemError("validation", `${key} does not belong to ${b.verb}`);
    }
  }
  const key = own[b.verb];
  const params = key === undefined ? {} : given[key];
  if (key !== undefined && key !== "stopRequest" && params === undefined) {
    throw new ProblemError("validation", `${b.verb} needs ${key}`);
  }
  if (b.verb === "stop_request") {
    if (b.revision !== undefined)
      throw new ProblemError("validation", "a stop request has no revision");
  } else if (b.revision === undefined) {
    throw new ProblemError("validation", `${b.verb} needs a revision`);
  }
  if (RUN_SCOPED.has(b.verb) && !UUID.test(b.revision ?? "")) {
    throw new ProblemError("validation", "the revision of this verb is the run ID");
  }
  if (b.verb === "dispatch" && !/^[0-9a-f]{64}$/.test(b.revision ?? "")) {
    throw new ProblemError(
      "validation",
      "the revision of a dispatch is the mission file's SHA-256",
    );
  }
  return params ?? {};
}

/** JSON with sorted keys (RFC 8785 for the strings, integers and booleans used here). */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The v1 Command for a request (packages/proto). */
function buildCommand(
  b: Body,
  ttlMs: number,
  issuedAt: Date,
  personId: string,
  now: Date,
): Uint8Array {
  const base = { commandId: b.commandId, issuedAt, ttlMs, revision: b.revision ?? "" };
  const body: Partial<Command> =
    b.verb === "dispatch"
      ? {
          dispatch: {
            runId: b.dispatch?.runId ?? "",
            robotMissionName: b.dispatch?.missionName ?? "",
          },
        }
      : b.verb === "pause"
        ? { pause: {} }
        : b.verb === "resume"
          ? { resume: {} }
          : b.verb === "skip_poi"
            ? { skipPoi: { poiId: b.skipPoi?.poiId ?? "", reason: b.skipPoi?.reason ?? "" } }
            : b.verb === "end_mission"
              ? { endMission: {} }
              : b.verb === "stop_request"
                ? { stopRequest: { reason: b.stopRequest?.reason ?? "" } }
                : { reset: { confirmedByPersonId: personId, confirmedAt: now } };
  return Command.encode(Command.fromPartial({ ...base, ...body })).finish();
}

/** v1 error reasons the audit list names (packages/db audit actions). */
const ERROR_REASONS = new Set([
  "stop_request",
  "position_lost",
  "recovery_failed",
  "nav_link_failure",
  "internal_check_failed",
  "other",
]);

/**
 * The reason and time of the error a reset names, from presence, when the
 * robot still holds that error ID; otherwise nothing (the robot will refuse it).
 */
async function latchedError(
  q: Query,
  robotId: string,
  errorId: string,
): Promise<{ error_reason?: string; error_since?: string }> {
  const rows = await q.query<{
    error_id: string | null;
    error_reason: string | null;
    error_since: Date | null;
  }>("SELECT error_id, error_reason, error_since FROM app.robot_presence WHERE robot_id = $1", [
    robotId,
  ]);
  const p = rows[0];
  if (p === undefined || p.error_id !== errorId) return {};
  return {
    ...(p.error_reason !== null && ERROR_REASONS.has(p.error_reason)
      ? { error_reason: p.error_reason }
      : {}),
    ...(p.error_since !== null ? { error_since: p.error_since.toISOString() } : {}),
  };
}

async function stored(q: Query, commandId: string): Promise<CommandRow | undefined> {
  const rows = await q.query<CommandRow>(`SELECT ${COLUMNS} FROM app.commands WHERE id = $1`, [
    commandId,
  ]);
  return rows[0];
}

/** The stored command for a repeat of the same request, or 409. */
function repeatOf(row: CommandRow, robotId: string, hash: Buffer): Static<typeof CommandSchema> {
  if (row.robot_id !== robotId || !row.request_hash.equals(hash)) {
    throw new ProblemError("command-id-conflict");
  }
  return toCommand(row);
}

const isPrimaryKeyClash = (err: unknown): boolean => {
  const cause = (err as { cause?: unknown } | null)?.cause ?? err;
  const { code, constraint } = (cause ?? {}) as { code?: unknown; constraint?: unknown };
  return code === "23505" && constraint === "commands_pkey";
};

function personOf(request: FastifyRequest): string {
  const id = request.principal?.personId;
  if (id === undefined || id === null) throw new Error("command route without a person");
  return id;
}

function tenantOf(request: FastifyRequest): string {
  const id = request.principal?.tenantId;
  if (id === undefined || id === null) throw new Error("command route without a tenant");
  return id;
}

export function commandRoutes({ bus, now, ratePerMin }: CommandRouteOptions) {
  return function register(app: FastifyInstance): void {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();
    // Per console session (F-08 §29): the key is the session cookie's hash,
    // never the cookie itself; a request without one falls back to its address
    // and is then refused by the session check.
    const rateLimit = {
      max: ratePerMin ?? 30,
      timeWindow: 60_000,
      keyGenerator: (request: FastifyRequest) => {
        const cookie = request.cookies[SESSION_COOKIE];
        return cookie ? `session:${hashSessionId(cookie).toString("hex")}` : `ip:${request.ip}`;
      },
    };

    r.post(
      "/v1/sites/:siteId/robots/:robotId/commands",
      {
        config: {
          auth: { authority: "tenant", capability: command },
          audit: { action: "robots.command.issued" },
          rateLimit,
        },
        schema: {
          summary:
            "Send a command to a robot (dispatch, pause, resume, skip POI, end mission, stop request, reset)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          body: CommandBody,
          response: { 200: CommandSchema, 202: CommandSchema },
        },
      },
      async (request, reply) => {
        const b = request.body;
        const { siteId, robotId } = request.params;
        const personId = personOf(request);
        const tenantId = tenantOf(request);
        const params = verbParams(b);
        const ttlMs = b.ttlMs ?? (b.verb === "dispatch" ? DISPATCH_TTL_MS : DEFAULT_TTL_MS);
        const hash = createHash("sha256")
          .update(
            canonicalJson({ robotId, verb: b.verb, ttlMs, revision: b.revision ?? "", params }),
          )
          .digest();
        const at = now();
        // The clock robot-link answers ClockProbes with (F-06 Time rules).
        const issuedAt = new Date(Date.now());
        const expiresAt = new Date(issuedAt.getTime() + ttlMs);

        const queue = () =>
          request.tenantTx(async (q) => {
            const existing = await stored(q, b.commandId);
            if (existing)
              return { status: 200 as const, command: repeatOf(existing, robotId, hash) };
            await robotAtSite(q, siteId, robotId);
            const payload = buildCommand(b, ttlMs, issuedAt, personId, at);
            const latched =
              b.verb === "reset" ? await latchedError(q, robotId, b.revision ?? "") : {};
            const ref = q.audit({
              action: "robots.command.issued",
              stage: "requested",
              target: { kind: "robot", id: robotId },
              details: { command_id: b.commandId, verb: b.verb, ttl_ms: ttlMs, ...latched },
            });
            q.afterAudit(async (tail) => {
              await tail.query(
                `INSERT INTO app.commands (tenant_id, id, robot_id, verb, payload, revision, issued_at,
                   ttl_ms, expires_at, requested_seq, request_hash, issued_by, correlation_id)
                 VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                [
                  b.commandId,
                  robotId,
                  b.verb,
                  Buffer.from(payload),
                  b.revision ?? "",
                  issuedAt,
                  ttlMs,
                  expiresAt,
                  tail.seqOf(ref).toString(),
                  hash,
                  personId,
                  request.correlationId,
                ],
              );
            });
            await bus.publish(
              {
                v: 1,
                type: "robot.command.queued",
                tenantId,
                siteId,
                robotId,
                commandId: b.commandId,
                at: at.toISOString(),
              },
              q,
            );
            return {
              status: 202 as const,
              command: {
                commandId: b.commandId,
                robotId,
                verb: b.verb,
                state: "queued" as const,
                revision: b.revision ?? "",
                ttlMs,
                issuedAt: issuedAt.toISOString(),
                expiresAt: expiresAt.toISOString(),
                rejectReason: null,
                missionResult: null,
                answeredAt: null,
              },
            };
          });

        let result: { status: 200 | 202; command: Static<typeof CommandSchema> };
        try {
          result = await queue();
        } catch (err) {
          if (isPrimaryKeyClash(err)) {
            // A simultaneous request with the same command ID committed first.
            result = await request.tenantTx(async (q) => {
              const row = await stored(q, b.commandId);
              if (!row) throw new ProblemError("command-not-queued");
              return { status: 200 as const, command: repeatOf(row, robotId, hash) };
            });
          } else if (isRetryableDbError(err) || err instanceof CommitOutcomeUnknown) {
            request.log.warn({ err, command_id: b.commandId }, "command not queued");
            throw new ProblemError(
              "command-not-queued",
              "The command may not have been queued. Repeat it with the same commandId.",
            );
          } else {
            throw err;
          }
        }
        request.log.info(
          {
            event: "command.queued",
            command_id: b.commandId,
            robot_id: robotId,
            verb: b.verb,
            status: result.status,
          },
          "command queued",
        );
        return reply.code(result.status).send(result.command);
      },
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId/commands",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "A robot's commands, newest first",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          querystring: PageQuery,
          response: { 200: CommandListSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const { siteId, robotId } = request.params;
          await robotAtSite(q, siteId, robotId);
          const limit = request.query.limit ?? DEFAULT_LIMIT;
          const after =
            request.query.cursor === undefined ? null : decodeCursor(request.query.cursor);
          const rows = await q.query<CommandRow>(
            `SELECT ${COLUMNS} FROM app.commands
             WHERE robot_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
             ORDER BY created_at DESC, id DESC LIMIT $4`,
            [robotId, after?.[0] ?? null, after?.[1] ?? null, limit + 1],
          );
          const items = rows.slice(0, limit);
          const last = items.at(-1);
          return {
            items: items.map(toCommand),
            nextCursor:
              rows.length > limit && last !== undefined
                ? encodeCursor(last.created_at.toISOString(), last.id)
                : null,
          };
        }),
    );

    r.get(
      "/v1/sites/:siteId/robots/:robotId/commands/:commandId",
      {
        config: { auth: { authority: "tenant", capability: view }, audit: "none" },
        schema: {
          summary: "One command and its state",
          security: [{ consoleSession: [] }],
          params: CommandParams,
          response: { 200: CommandSchema },
        },
      },
      (request) =>
        request.tenantTx(async (q) => {
          const { siteId, robotId, commandId } = request.params;
          await robotAtSite(q, siteId, robotId);
          const row = await stored(q, commandId);
          if (!row || row.robot_id !== robotId) throw new ProblemError("not-found");
          return toCommand(row);
        }),
    );
  };
}
