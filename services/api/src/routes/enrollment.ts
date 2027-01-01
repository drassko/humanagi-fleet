/**
 * Robot enrollment (F-07, Technical Plan §5, §8; ADR-0042; plan item 25),
 * served on the robot hostname only. No session: the token authenticates.
 *
 * 1. Parse the token and its check (a bad one names no tenant: logged, not audited).
 * 2. Look up, without locking, the token and its robot under row-level
 *    security for the token's tenant, and the tenant's status.
 * 3. Decide: a refusal of a known robot is audited in its own transaction,
 *    which commits; a replay of the current certificate writes nothing.
 * 4. Issue: lock the token, re-check it, sign, supersede the previous
 *    certificate, bind the token. A request that lost a race to the same token
 *    rolls back and decides again from a fresh read.
 */
import { timingSafeEqual } from "node:crypto";
import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import {
  CsrError,
  csrPublicKeySha256,
  decodeEnrollmentToken,
  secretHash,
  TokenFormatError,
  type EnrollmentToken,
} from "@humanagi/robot-identity";
import type { LiveBus } from "@humanagi/shared/live";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Db, Query } from "../db/index.js";
import { ProblemError, type ProblemSlug } from "../plugins/problem.js";
import { isSigner, type SignerOrMissing } from "../robots/signer.js";
import { isSigningKey, type SigningKeyOrMissing } from "../signing/key.js";
import { endCurrentCertificate } from "../robots/store.js";
import { EnrollBody, EnrollResultSchema } from "./robot-schemas.js";

export interface EnrollmentRouteOptions {
  db: Pick<Db, "tx" | "tenantSummary">;
  signer: SignerOrMissing;
  bus: LiveBus;
  ratePerMin: number;
  now: () => Date;
  /**
   * F-18a (ADR-0027, design §4): the platform signing key whose public half the
   * answer carries, so the robot can verify delivery offers. Absent or missing,
   * the answer leaves `signingKey` out.
   */
  signingKey?: SigningKeyOrMissing | undefined;
}

/** Why an enrollment of a known robot was refused (the audit `reason`). */
type Refusal =
  | "wrong-secret"
  | "token-expired"
  | "token-cancelled"
  | "token-used"
  | "key-mismatch"
  | "certificate-ended"
  | "robot-retired"
  | "tenant-not-active"
  | "csr-invalid"
  | "key-type-unsupported";

const PROBLEM_OF: Record<Refusal, ProblemSlug> = {
  "wrong-secret": "enrollment-token-invalid",
  "token-expired": "enrollment-token-expired",
  "token-cancelled": "enrollment-token-cancelled",
  "token-used": "enrollment-token-used",
  "key-mismatch": "enrollment-token-used",
  "certificate-ended": "enrollment-token-used",
  "robot-retired": "robot-retired",
  "tenant-not-active": "tenant-not-active",
  "csr-invalid": "csr-invalid",
  "key-type-unsupported": "key-type-unsupported",
};

interface TokenLookup {
  id: string;
  robot_id: string;
  secret_sha256: Buffer;
  expires_at: Date;
  cancelled_at: Date | null;
  used_at: Date | null;
  bound_public_key_sha256: Buffer | null;
  certificate_id: string | null;
  robot_name: string;
  site_id: string | null;
  retired_at: Date | null;
  current_certificate_id: string | null;
  bound_certificate_pem: string | null;
  bound_not_after: Date | null;
  bound_ended_at: Date | null;
}

const LOOKUP = `
  SELECT t.id, t.robot_id, t.secret_sha256, t.expires_at, t.cancelled_at, t.used_at,
         t.bound_public_key_sha256, t.certificate_id,
         r.name AS robot_name, r.site_id, r.retired_at, r.current_certificate_id,
         c.certificate_pem AS bound_certificate_pem, c.not_after AS bound_not_after,
         c.ended_at AS bound_ended_at
  FROM app.robot_enrollment_tokens t
  JOIN app.robots r ON r.id = t.robot_id
  LEFT JOIN app.robot_certificates c ON c.id = t.certificate_id
  WHERE t.id = $1`;

type Decision =
  | { kind: "refuse"; reason: Refusal; robotId: string }
  | { kind: "replay"; pem: string; notAfter: Date; robotId: string; robotName: string }
  | { kind: "issue"; robotId: string; robotName: string; siteId: string; keyHash: Buffer };

/** Thrown inside the issue transaction to roll it back when another request used the token first. */
class LostRace extends Error {}

function sameHash(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

async function decide(
  db: EnrollmentRouteOptions["db"],
  requestId: string,
  token: EnrollmentToken,
  csrPem: string,
  now: Date,
): Promise<Decision | null> {
  const row = await db.tx(
    { tenantId: token.tenantId, requestId, actor: { kind: "system" } },
    async (q) => (await q.query<TokenLookup>(LOOKUP, [token.tokenId]))[0],
  );
  if (row === undefined) return null; // unknown tenant or token: names no robot
  const robotId = row.robot_id;
  const refuse = (reason: Refusal): Decision => ({ kind: "refuse", reason, robotId });
  if (!sameHash(secretHash(token.secret), row.secret_sha256)) return refuse("wrong-secret");
  const tenant = await db.tenantSummary(token.tenantId);
  if (tenant?.status !== "active") return refuse("tenant-not-active");
  if (row.retired_at !== null || row.site_id === null) return refuse("robot-retired");
  if (row.cancelled_at !== null) return refuse("token-cancelled");

  let keyHash: Buffer;
  try {
    keyHash = await csrPublicKeySha256(csrPem);
  } catch (err) {
    if (err instanceof CsrError) return refuse(err.code);
    throw err;
  }

  if (row.used_at !== null) {
    if (row.bound_public_key_sha256 === null || !sameHash(keyHash, row.bound_public_key_sha256)) {
      return refuse("key-mismatch");
    }
    const current =
      row.certificate_id !== null &&
      row.certificate_id === row.current_certificate_id &&
      row.bound_ended_at === null;
    if (!current || row.bound_certificate_pem === null || row.bound_not_after === null) {
      return refuse("certificate-ended");
    }
    return {
      kind: "replay",
      pem: row.bound_certificate_pem,
      notAfter: row.bound_not_after,
      robotId,
      robotName: row.robot_name,
    };
  }
  if (row.expires_at.getTime() <= now.getTime()) return refuse("token-expired");
  return { kind: "issue", robotId, robotName: row.robot_name, siteId: row.site_id, keyHash };
}

export function enrollmentRoutes({
  db,
  signer,
  bus,
  ratePerMin,
  now,
  signingKey,
}: EnrollmentRouteOptions) {
  const rateLimit = { max: ratePerMin, timeWindow: 60_000 };
  // The raw 32-byte public key in base64, and its ID (DeliveryOffer.key_id).
  const keyField = isSigningKey(signingKey)
    ? {
        signingKey: {
          keyId: signingKey.keyId,
          publicKey: signingKey.publicKeyRaw.toString("base64"),
        },
      }
    : {};

  // The client address is the only trace of a refusal that names no tenant, and
  // is not audited; it is Nginx's $remote_addr (trustProxy, server.ts).
  function refusedLog(request: FastifyRequest, reason: string, tokenId: string | null): void {
    request.log.info(
      { event: "robot.enroll.refused", reason, token_id: tokenId, client_address: request.ip },
      "robot enrollment refused",
    );
  }

  async function auditRefusal(
    requestId: string,
    token: EnrollmentToken,
    robotId: string,
    reason: Refusal,
  ): Promise<void> {
    await db.tx({ tenantId: token.tenantId, requestId, actor: { kind: "robot", robotId } }, (q) => {
      q.audit({
        action: "robots.enrollment.refused",
        target: { kind: "robot", id: robotId },
        details: { token_id: token.tokenId, reason },
      });
      return Promise.resolve();
    });
  }

  return (app: FastifyInstance) => {
    const r = app.withTypeProvider<TypeBoxTypeProvider>();

    r.get(
      "/v1/robot-enrollment/ca",
      {
        config: { auth: "public", audit: "none" },
        schema: {
          summary:
            "The robot CA chain (intermediate, then root), checked by robots against their token's pin",
          response: { 200: { type: "string" } },
        },
      },
      async (_request, reply) => {
        if (!isSigner(signer)) throw new ProblemError("enrollment-unavailable");
        return reply
          .type("application/pem-certificate-chain")
          .send(`${signer.chainPem.trim()}\n${signer.rootPem.trim()}\n`);
      },
    );

    r.post(
      "/v1/robot-enrollment",
      {
        config: { auth: "public", audit: { action: "robots.certificate.issued" }, rateLimit },
        bodyLimit: 16_384,
        schema: {
          summary: "Enroll a robot: a one-time token and a certificate request give a certificate",
          body: EnrollBody,
          response: { 200: EnrollResultSchema },
        },
      },
      async (request) => {
        if (!isSigner(signer)) throw new ProblemError("enrollment-unavailable");
        let token: EnrollmentToken;
        try {
          token = decodeEnrollmentToken(request.body.token);
        } catch (err) {
          if (err instanceof TokenFormatError) {
            refusedLog(request, err.code, null);
            throw new ProblemError("enrollment-token-invalid");
          }
          throw err;
        }

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const decision = await decide(db, request.id, token, request.body.csr, now());
          if (decision === null) {
            refusedLog(request, "unknown-token", token.tokenId);
            throw new ProblemError("enrollment-token-invalid");
          }
          if (decision.kind === "refuse") {
            refusedLog(request, decision.reason, token.tokenId);
            await auditRefusal(request.id, token, decision.robotId, decision.reason);
            throw new ProblemError(PROBLEM_OF[decision.reason]);
          }
          if (decision.kind === "replay") {
            return {
              certificate: decision.pem,
              chain: signer.chainPem,
              ...keyField,
              ...keyField,
              robot: { id: decision.robotId, tenantId: token.tenantId, name: decision.robotName },
              notAfter: decision.notAfter.toISOString(),
            };
          }
          try {
            return await issue(request.id, token, decision, request.body.csr);
          } catch (err) {
            if (!(err instanceof LostRace)) throw err;
            // Another request used the token first: decide again from a fresh read.
          }
        }
        throw new Error("enrollment did not settle after a lost race");
      },
    );

    async function issue(
      requestId: string,
      token: EnrollmentToken,
      d: Extract<Decision, { kind: "issue" }>,
      csrPem: string,
    ) {
      if (!isSigner(signer)) throw new ProblemError("enrollment-unavailable");
      return db.tx(
        { tenantId: token.tenantId, requestId, actor: { kind: "robot", robotId: d.robotId } },
        async (q: Query) => {
          const locked = await q.query<{ open: boolean }>(
            `SELECT (t.used_at IS NULL AND t.cancelled_at IS NULL AND t.expires_at > now()
                     AND r.retired_at IS NULL) AS open
             FROM app.robot_enrollment_tokens t JOIN app.robots r ON r.id = t.robot_id
             WHERE t.id = $1 FOR UPDATE OF t, r`,
            [token.tokenId],
          );
          if (locked[0]?.open !== true) throw new LostRace();
          const issued = await signer.sign({
            csrPem,
            tenantId: token.tenantId,
            robotId: d.robotId,
          });
          const superseded = await endCurrentCertificate(q, d.robotId, "superseded", null);
          const rows = await q.query<{ id: string }>(
            `INSERT INTO app.robot_certificates (tenant_id, robot_id, serial_hex, fingerprint_sha256,
               public_key_sha256, not_before, not_after, issuer_key_id, certificate_pem, token_id)
             VALUES (app.current_tenant(), $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
            [
              d.robotId,
              issued.serialHex,
              issued.fingerprintSha256,
              issued.publicKeySha256,
              issued.notBefore,
              issued.notAfter,
              issued.issuerKeyId,
              issued.certificatePem,
              token.tokenId,
            ],
          );
          const certificateId = rows[0]?.id;
          if (certificateId === undefined) throw new Error("certificate insert returned no row");
          await q.query("UPDATE app.robots SET current_certificate_id = $2 WHERE id = $1", [
            d.robotId,
            certificateId,
          ]);
          await q.query(
            `UPDATE app.robot_enrollment_tokens SET used_at = now(), bound_public_key_sha256 = $2,
               certificate_id = $3 WHERE id = $1`,
            [token.tokenId, d.keyHash, certificateId],
          );
          q.audit({
            action: "robots.certificate.issued",
            target: { kind: "robot", id: d.robotId },
            details: {
              certificate_id: certificateId,
              serial_hex: issued.serialHex,
              fingerprint_sha256: issued.fingerprintSha256.toString("hex"),
              not_after: issued.notAfter.toISOString(),
              token_id: token.tokenId,
              superseded_certificate_id: superseded,
            },
          });
          await bus.publish(
            {
              v: 1,
              type: "robot.certificate.changed",
              tenantId: token.tenantId,
              siteId: d.siteId,
              robotId: d.robotId,
              at: now().toISOString(),
            },
            q,
          );
          return {
            certificate: issued.certificatePem,
            chain: signer.chainPem,
            ...keyField,
            robot: { id: d.robotId, tenantId: token.tenantId, name: d.robotName },
            notAfter: issued.notAfter.toISOString(),
          };
        },
      );
    }
  };
}
