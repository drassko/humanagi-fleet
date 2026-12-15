/**
 * The provisioning broker (F-31 Technical Plan §3, ADR-0034 amendment): a
 * long-running container that holds the provisioning secret and serves the six
 * invitee verbs to `api` only. HTTPS with TLS 1.3; a client certificate is
 * required and must name `api` (SAN DNS:api) with clientAuth usage. It has no
 * database login and trusts `api` for which tenant and organization a call
 * concerns; it enforces the account side through the ownership rule.
 *
 * A plain-HTTP health endpoint listens on 127.0.0.1 only, for the container's
 * health check, which has no client certificate.
 */
import { createServer, type Server } from "node:http";
import type { TLSSocket } from "node:tls";
import { createLogger, withExactRedaction, type Logger } from "@humanagi/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { Type, type TSchema } from "typebox";
import { loadBrokerConfig } from "../config.js";
import { clientCredentialsToken, KeycloakAdmin, KeycloakError } from "../keycloak/admin-client.js";
import { PROVISIONER_CLIENT, REALM } from "../keycloak/realm/spec.js";
import { VERBS } from "./broker-client.js";
import { createInvitees, InviteeRefused, subjectHash, type Invitees } from "./invitee.js";

const CLIENT_AUTH_OID = "1.3.6.1.5.5.7.3.2";

const Id = Type.String({ minLength: 1, maxLength: 128 });
const Email = Type.String({ minLength: 3, maxLength: 254, pattern: "^[^\\s@]+@[^\\s@]+$" });
const Name = Type.String({ minLength: 1, maxLength: 100 });
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });

const BODIES = {
  ensureInvitee: obj({
    tenantId: Id,
    orgId: Id,
    email: Email,
    firstName: Name,
    lastName: Name,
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

/** True when the peer certificate names `api` and allows client authentication. */
export function isApiClient(cert: { subjectaltname?: string; ext_key_usage?: string[] }): boolean {
  const names = (cert.subjectaltname ?? "").split(",").map((n) => n.trim());
  return names.includes("DNS:api") && (cert.ext_key_usage ?? []).includes(CLIENT_AUTH_OID);
}

export interface BrokerOptions {
  invitees: Invitees;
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
  const app = await buildBroker({ invitees: createInvitees(keycloak), logger, tls: cfg.tls });
  await app.listen({ host: "0.0.0.0", port: cfg.port });
  const health = startHealth(cfg.healthPort);
  logger.info({ event: "broker.started", port: cfg.port }, "provision broker listening");
  const stop = () => {
    health.close();
    void app.close().then(() => process.exit(0));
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
