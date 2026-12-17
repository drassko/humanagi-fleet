/**
 * Enrollment tokens (F-07, Technical Plan §3, §4; plan item 24). Only tenant
 * admins hold `robots.enroll`, so it is admin-only by derivation and the route
 * registry requires a recent second factor (ADR-0032). The token is returned
 * once and never stored: only its secret's SHA-256 is.
 */
import { randomBytes } from "node:crypto";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { encodeEnrollmentToken, secretHash, spkiPin } from "@humanagi/robot-identity";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ProblemError } from "../plugins/problem.js";
import { isSigner, type SignerOrMissing } from "../robots/signer.js";
import { cancelOpenToken, robotAtSite } from "../robots/store.js";
import { IssuedTokenSchema, RobotParams } from "./robot-schemas.js";
import { NoContent } from "./schemas.js";

export interface RobotTokenRouteOptions {
  signer: SignerOrMissing;
  /** The robot hostname and port, as tokens carry it (ADR-0042). */
  hostname: string;
  now: () => Date;
}

const TOKEN_LIFETIME_MS = 24 * 3_600_000;
const enroll = { name: "robots.enroll" as const, level: "site" as const, siteParam: "siteId" };

function ids(request: FastifyRequest): { personId: string; tenantId: string } {
  const p = request.principal;
  if (p === null || p.tenantId === null) throw new Error("token route without a tenant session");
  return { personId: p.personId, tenantId: p.tenantId };
}

export function robotTokenRoutes({ signer, hostname, now }: RobotTokenRouteOptions) {
  // The pin is the robot CA root's; with no signer there is nothing to pin.
  const pin = isSigner(signer) ? spkiPin(signer.rootPem) : null;

  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.post(
      "/v1/sites/:siteId/robots/:robotId/enrollment-token",
      {
        config: {
          auth: { authority: "tenant", capability: enroll, mfa: true },
          audit: { action: "robots.token.issued" },
        },
        schema: {
          summary: "Issue a one-time enrollment token (returned once; valid 24 hours)",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 201: IssuedTokenSchema },
        },
      },
      async (request, reply) => {
        if (pin === null) throw new ProblemError("enrollment-unavailable");
        const { siteId, robotId } = request.params;
        const { personId, tenantId } = ids(request);
        const secret = randomBytes(32);
        const expiresAt = new Date(now().getTime() + TOKEN_LIFETIME_MS);
        const tokenId = await request.tenantTx(async (q) => {
          await robotAtSite(q, siteId, robotId, true);
          const cancelled = await cancelOpenToken(q, robotId, personId);
          const rows = await q.query<{ id: string }>(
            `INSERT INTO app.robot_enrollment_tokens (tenant_id, robot_id, secret_sha256, issued_by, expires_at)
             VALUES (app.current_tenant(), $1, $2, $3, $4) RETURNING id`,
            [robotId, secretHash(secret), personId, expiresAt],
          );
          const id = rows[0]?.id;
          if (id === undefined) throw new Error("token insert returned no row");
          q.audit({
            action: "robots.token.issued",
            target: { kind: "robot", id: robotId },
            details: {
              token_id: id,
              expires_at: expiresAt.toISOString(),
              cancelled_token_id: cancelled,
            },
          });
          return id;
        });
        const token = encodeEnrollmentToken({ tenantId, tokenId, secret, host: hostname, pin });
        return reply.code(201).send({ token, tokenId, expiresAt: expiresAt.toISOString() });
      },
    );

    r.delete(
      "/v1/sites/:siteId/robots/:robotId/enrollment-token",
      {
        config: {
          auth: { authority: "tenant", capability: enroll, mfa: true },
          audit: { action: "robots.token.cancelled" },
        },
        schema: {
          summary: "Cancel the robot's open enrollment token",
          security: [{ consoleSession: [] }],
          params: RobotParams,
          response: { 204: NoContent },
        },
      },
      async (request, reply) => {
        const { siteId, robotId } = request.params;
        const { personId } = ids(request);
        await request.tenantTx(async (q) => {
          await robotAtSite(q, siteId, robotId, true);
          const cancelled = await cancelOpenToken(q, robotId, personId);
          if (cancelled === null)
            throw new ProblemError("not-found", "the robot has no open token");
          q.audit({
            action: "robots.token.cancelled",
            target: { kind: "robot", id: robotId },
            details: { token_id: cancelled },
          });
        });
        return reply.code(204).send(null);
      },
    );
  };
}
