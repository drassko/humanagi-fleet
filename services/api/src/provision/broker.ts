/**
 * The provisioning broker (F-31 Technical Plan §3, ADR-0034 amendment): a
 * long-running container that holds the provisioning secret and serves the six
 * invitee verbs to `api` only. HTTPS with TLS 1.3; a client certificate is
 * required and must name `api` (SAN DNS:api) with clientAuth usage. It trusts
 * `api` for which tenant and organization a call concerns; it enforces the
 * account side through the ownership rule.
 *
 * F-39 (Technical Plan §3, ADR-0040) adds three platform verbs, served by the
 * provisioning service, and a database login for them: `humanagi_provisioner`,
 * which may only execute the provisioning functions. Each platform request
 * carries `api`'s request ID (X-Request-Id), used as the audit request ID; a
 * refusal answers `{ error: "refused", code }`. It trusts `api` for which super
 * admin is acting (`actorId`), and the database checks that person's grant.
 *
 * A plain-HTTP health endpoint listens on 127.0.0.1 only, for the container's
 * health check, which has no client certificate.
 */
import { createServer, type Server } from "node:http";
import type { TLSSocket } from "node:tls";
import {
  CORRELATION_ID_PATTERN,
  createLogger,
  withExactRedaction,
  type Logger,
} from "@humanagi/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { Type, type TSchema } from "typebox";
import { BROKER_DB_CONNECTIONS, BROKER_LOCK_CONNECTIONS, loadBrokerConfig } from "../config.js";
import { LockPoolBusy } from "../db/errors.js";
import { createPlatformDb } from "../db/platform.js";
import { clientCredentialsToken, KeycloakAdmin, KeycloakError } from "../keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../keycloak/realm/spec.js";
import { PLATFORM_VERBS, VERBS } from "./broker-client.js";
import { Email, PersonName } from "../routes/schemas.js";
import { createInvitees, InviteeRefused, subjectHash, type Invitees } from "./invitee.js";
import { ProvisionRefused, type RefusalCode } from "./refused.js";
import { createProvisioning, type Provisioning } from "./service.js";

const CLIENT_AUTH_OID = "1.3.6.1.5.5.7.3.2";

const Id = Type.String({ minLength: 1, maxLength: 128 });
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });

const BODIES = {
  ensureInvitee: obj({
    tenantId: Id,
    orgId: Id,
    email: Email,
    firstName: PersonName,
    lastName: PersonName,
    admin: Type.Boolean(),
    allowNew: Type.Boolean(),
    allowExisting: Type.Boolean(),
  }),
  reissueCode: obj({
    tenantId: Id,
    orgId: Id,
    subject: Id,
    admin: Type.Boolean(),
    discard: Type.Boolean(),
  }),
  leaveOrganization: obj({ tenantId: Id, orgId: Id, subject: Id }),
  discardInvitee: obj({ tenantId: Id, orgId: Id, subject: Id }),
  taggedAccounts: obj({ tenantId: Id, orgId: Id }),
  orgMembers: obj({ tenantId: Id, orgId: Id }),
} as const;

// F-39 platform verbs: the same field limits as the API routes.
const Uuid = Type.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});
const Admin = obj({ email: Email, firstName: PersonName, lastName: PersonName });
const PLATFORM_BODIES = {
  listTenants: obj({}),
  createTenant: obj({
    actorId: Uuid,
    name: Type.String({ minLength: 1, maxLength: 200 }),
    alias: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,62}$" }),
    emailDomains: Type.Array(Type.String({ minLength: 1, maxLength: 253 }), {
      minItems: 1,
      maxItems: 20,
    }),
    admin: Admin,
  }),
  inviteTenantAdmin: obj({
    actorId: Uuid,
    tenantId: Uuid,
    reason: Type.Union([Type.Null(), Type.String({ minLength: 1, maxLength: 500 })]),
    admin: Admin,
  }),
} as const;

/** The broker's status for each refusal (Technical Plan §3). */
export const REFUSAL_STATUS: Record<RefusalCode, number> = {
  "alias-taken": 409,
  "name-taken": 409,
  "tenant-exists": 409,
  "domains-differ": 409,
  "domain-taken": 409,
  "email-domain-not-allowed": 403,
  "pending-elsewhere": 409,
  "tenant-has-admins": 409,
  "tenant-not-active": 409,
  "tenant-not-found": 404,
  "in-progress": 409,
  "email-invalid": 422,
  "alias-invalid": 422,
  "name-invalid": 422,
  "domains-required": 422,
  // Only the bootstrap commands reach these; the broker never should.
  "account-exists": 422,
  "person-not-found": 422,
  "person-ambiguous": 422,
  // F-11: only the sensor host commands reach these; the broker never should.
  "descriptor-invalid": 422,
  "descriptor-conflict": 422,
  "descriptor-out-of-order": 422,
  "descriptor-needs-major": 422,
  "descriptor-id-not-local": 422,
  "unknown-type": 422,
  "unknown-robot-model": 422,
  "unit-exists": 422,
  "label-taken": 422,
  "unit-not-found": 422,
  "slot-mismatch": 422,
  "unit-in-kit": 422,
  "unit-retired": 422,
  "unit-held": 422,
  "not-assigned": 422,
};

/** Seconds a client waits before retrying when the lock pool is full. */
const RETRY_AFTER_S = 5;

/** True when the peer certificate names `api` and allows client authentication. */
export function isApiClient(cert: { subjectaltname?: string; ext_key_usage?: string[] }): boolean {
  const names = (cert.subjectaltname ?? "").split(",").map((n) => n.trim());
  return names.includes("DNS:api") && (cert.ext_key_usage ?? []).includes(CLIENT_AUTH_OID);
}

export interface BrokerOptions {
  invitees: Invitees;
  /** The provisioning service behind the platform verbs (F-39); absent, they answer 503. */
  provisioning?: Provisioning;
  logger: Logger;
  /** Absent in unit tests (plain HTTP through inject); always set in the container. */
  tls?: { cert: Buffer; key: Buffer; ca: Buffer };
}

export async function buildBroker(options: BrokerOptions): Promise<FastifyInstance> {
  const log = withExactRedaction(options.logger, ["code"]);
  const app = Fastify({
    logger: false,
    // Refuse unknown properties instead of stripping them, as the API does.
    ajv: { customOptions: { removeAdditional: false } },
    ...(options.tls
      ? {
          https: {
            cert: options.tls.cert,
            key: options.tls.key,
            ca: options.tls.ca,
            minVersion: "TLSv1.3" as const,
            requestCert: true,
            rejectUnauthorized: true,
          },
        }
      : {}),
  });

  if (options.tls) {
    app.addHook("onRequest", async (request, reply) => {
      const peer = (request.raw.socket as TLSSocket).getPeerCertificate?.();
      if (peer === undefined || !isApiClient(peer)) {
        log.warn({ event: "broker.client_refused" }, "client certificate is not api's");
        return reply.code(403).send({ error: "forbidden" });
      }
    });
  }

  const v = options.invitees;
  for (const [verb, path] of Object.entries(VERBS) as [keyof typeof VERBS, string][]) {
    app.post(path, { schema: { body: BODIES[verb] } }, async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      const context = {
        event: "broker.verb",
        verb: path.slice(4),
        tenant_id: body["tenantId"],
        ...(typeof body["subject"] === "string" ? { subject: subjectHash(body["subject"]) } : {}),
      };
      try {
        const result: unknown = await (v[verb] as (a: unknown) => Promise<unknown>)(body);
        const kind = (result as { kind?: unknown } | undefined)?.kind;
        log.info({ ...context, ...(kind === undefined ? {} : { kind }) }, "verb answered");
        return result ?? null;
      } catch (err) {
        if (err instanceof InviteeRefused) {
          log.info({ ...context, kind: "email-refused" }, "verb refused");
          return reply.code(400).send({ error: "email-refused" });
        }
        log.error(
          {
            ...context,
            ...(err instanceof KeycloakError ? { keycloak_status: err.status } : {}),
            err: (err as Error).message,
          },
          "verb failed",
        );
        return reply.code(502).send({ error: "keycloak" });
      }
    });
  }
  const service = options.provisioning;
  const dispatch: Record<
    keyof typeof PLATFORM_VERBS,
    (p: Provisioning, requestId: string, body: Record<string, unknown>) => Promise<unknown>
  > = {
    listTenants: async (p, requestId) =>
      (await p.listTenants({ requestId, actor: { kind: "system" } })).map((t) => ({
        ...t,
        createdAt: t.createdAt.toISOString(),
      })),
    createTenant: async (p, requestId, b) => {
      const r = await p.createTenant(
        { requestId, actor: { kind: "person", id: b["actorId"] as string } },
        {
          name: b["name"] as string,
          alias: b["alias"] as string,
          emailDomains: b["emailDomains"] as string[],
          admin: b["admin"] as { email: string; firstName: string; lastName: string },
        },
      );
      return {
        tenantId: r.tenantId,
        personId: r.personId,
        link: r.link,
        code: r.code,
        invitedUntil: r.invitedUntil.toISOString(),
      };
    },
    inviteTenantAdmin: async (p, requestId, b) => {
      const r = await p.inviteTenantAdmin(
        { requestId, actor: { kind: "person", id: b["actorId"] as string } },
        {
          tenantId: b["tenantId"] as string,
          admin: b["admin"] as { email: string; firstName: string; lastName: string },
          reason: b["reason"] as string | null,
        },
      );
      return {
        membershipId: r.membershipId,
        personId: r.personId,
        link: r.link,
        code: r.code,
        invitedUntil: r.invitedUntil.toISOString(),
      };
    },
  };

  for (const [verb, path] of Object.entries(PLATFORM_VERBS) as [
    keyof typeof PLATFORM_VERBS,
    string,
  ][]) {
    app.post(path, { schema: { body: PLATFORM_BODIES[verb] } }, async (request, reply) => {
      const body = request.body as Record<string, unknown>;
      const requestId = request.headers["x-request-id"];
      const context = {
        event: "broker.verb",
        verb: path.slice(4),
        request_id: typeof requestId === "string" ? requestId : undefined,
        ...(typeof body["actorId"] === "string" ? { actor_id: body["actorId"] } : {}),
        ...(typeof body["tenantId"] === "string" ? { tenant_id: body["tenantId"] } : {}),
      };
      if (typeof requestId !== "string" || !CORRELATION_ID_PATTERN.test(requestId)) {
        log.warn({ ...context, request_id: undefined }, "verb refused: request ID");
        return reply.code(400).send({ error: "request-id" });
      }
      if (service === undefined) {
        log.error(context, "verb failed: no provisioning service");
        return reply.code(503).send({ error: "unavailable" });
      }
      try {
        const result = await dispatch[verb](service, requestId, body);
        log.info(context, "verb answered");
        return result;
      } catch (err) {
        const refusal =
          err instanceof ProvisionRefused
            ? err.code
            : err instanceof InviteeRefused
              ? ("email-invalid" as const)
              : undefined;
        if (refusal !== undefined) {
          // Logged as `refusal`: any field named `code` is redacted.
          log.info({ ...context, refusal }, "verb refused");
          return reply.code(REFUSAL_STATUS[refusal]).send({ error: "refused", code: refusal });
        }
        if (err instanceof LockPoolBusy) {
          log.warn(context, "verb refused: lock pool busy");
          return reply
            .code(503)
            .header("retry-after", String(RETRY_AFTER_S))
            .send({ error: "busy" });
        }
        log.error(
          {
            ...context,
            ...(err instanceof KeycloakError ? { keycloak_status: err.status } : {}),
            err: (err as Error).message,
          },
          "verb failed",
        );
        return reply.code(502).send({ error: "failed" });
      }
    });
  }
  return app;
}

/** The health endpoint, on loopback only. */
export function startHealth(port: number): Server {
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/health" ? 200 : 404;
    res.end();
  });
  server.listen(port, "127.0.0.1");
  return server;
}

async function main(): Promise<void> {
  const cfg = loadBrokerConfig(process.env);
  const logger = createLogger("provision-broker");
  const keycloak = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
  );
  const platformDb = createPlatformDb(cfg.db, {
    max: BROKER_DB_CONNECTIONS,
    lockMax: BROKER_LOCK_CONNECTIONS,
    applicationName: "humanagi-broker",
    append: "provisioning",
    onAfterCommitError: (err) => logger.error({ err }, "after-commit work failed"),
  });
  const provisioning = createProvisioning({
    platformDb,
    keycloak,
    publicOrigin: cfg.publicOrigin,
    logger,
  });
  const app = await buildBroker({
    invitees: createInvitees(keycloak),
    provisioning,
    logger,
    tls: cfg.tls,
  });
  await app.listen({ host: "0.0.0.0", port: cfg.port });
  const health = startHealth(cfg.healthPort);
  logger.info({ event: "broker.started", port: cfg.port }, "provision broker listening");
  const stop = () => {
    health.close();
    void app
      .close()
      .then(() => platformDb.close())
      .then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (process.argv[1]?.endsWith("provision/broker.ts")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  });
}
