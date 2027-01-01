/**
 * Assembles the API (F-03, T4; F-04): TLS 1.3, request IDs, problem+json errors,
 * the route registry, OpenAPI, rate limiting, the session check and CSRF guard,
 * then the routes. Used by index.ts and
 * by the tests, which leave out TLS and call `inject`.
 */
import type { Server } from "node:http";
import { BlockList, isIPv4 } from "node:net";
import Fastify, { type FastifyHttpOptions, type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { MemoryLiveBus, type LiveBus } from "@humanagi/shared/live";
import { encodeLiveEvent } from "@humanagi/shared/live/schema";
import type { Logger } from "@humanagi/shared";
import { authenticatePlugin } from "./auth/authenticate.js";
import { createOidc, type Oidc } from "./auth/oidc.js";
import { authRoutes } from "./auth/routes.js";
import {
  DEFAULT_MAP_MAX_PCD_BYTES,
  PLATFORM_ACTIONS_PER_HOUR,
  type AuthConfig,
  type TlsConfig,
} from "./config.js";
import type { Db } from "./db/index.js";
import { openapiPlugin } from "./plugins/openapi.js";
import { problemPlugin } from "./plugins/problem.js";
import { rateLimitPlugin } from "./plugins/rate-limit.js";
import { genReqId, requestIdPlugin } from "./plugins/request-id.js";
import type { NoAuditRoute } from "./audit/no-audit-routes.js";
import { routeRegistryPlugin } from "./plugins/route-registry.js";
import { healthRoutes } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { invitationRoutes, NO_BROKER } from "./routes/invitations.js";
import { peopleRoutes } from "./routes/people.js";
import { platformTenantRoutes } from "./routes/platform-tenants.js";
import type { BrokerClient } from "./provision/broker-client.js";
import { createInvitationLimit } from "./users/invitation-limit.js";
import { sitePeopleRoutes } from "./routes/site-people.js";
import { siteRoutes } from "./routes/sites.js";
import { enrollmentRoutes } from "./routes/enrollment.js";
import { robotTokenRoutes } from "./routes/robot-tokens.js";
import { commandRoutes } from "./routes/commands.js";
import { robotRoutes } from "./routes/robots.js";
import { sensorKitRoutes } from "./routes/sensor-kits.js";
import { fleetRoutes } from "./routes/fleet.js";
import { captureRoutes } from "./routes/captures.js";
import { mapEditorRoutes } from "./routes/map-editor.js";
import { robotReviewRoutes } from "./routes/robot-reviews.js";
import { poiRoutes } from "./routes/pois.js";
import { routeLegRoutes, type RouteLegOptions } from "./routes/route-legs.js";
import { routePlanRoutes } from "./routes/route-plans.js";
import { routeRoutes } from "./routes/routes.js";
import { TablesCache } from "./db/route-tables.js";
import type { PlanCaps } from "./db/route-plans.js";
import { mapRoutes } from "./routes/maps.js";
import { historyRoutes } from "./routes/history.js";
import { liveMapRoutes } from "./routes/live-map.js";
import { fileSigner, type ObjectStoreConfig } from "./storage/sign.js";
import type { SignerOrMissing } from "./robots/signer.js";
import type { SigningKeyOrMissing } from "./signing/key.js";
import { dispatchRoutes } from "./routes/dispatch.js";
import { LiveHub } from "./live/hub.js";
import { liveRoutes, MAX_MESSAGE_BYTES, type LiveTimings } from "./live/route.js";

// Private address ranges: the Docker network Nginx reaches the API from.
const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addAddress("::1", "ipv6");

/**
 * Trusts exactly one proxy hop, Nginx: X-Forwarded-For is read only when the
 * immediate peer (hop 0) is on a private network, and only its last entry,
 * which Nginx overwrites with $remote_addr. Fastify's numeric `trustProxy`
 * cannot express this: since 5.x it fails closed and ignores the header.
 */
export function trustNginxHop(address: string, hop: number): boolean {
  if (hop !== 0) return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  return PRIVATE.check(plain, isIPv4(plain) ? "ipv4" : "ipv6");
}

/** The database methods the server uses; tests pass fakes or the real `Db`. */
export type ServerDb = Pick<
  Db,
  | "ping"
  | "tx"
  | "resolveTenant"
  | "upsertPerson"
  | "personCodeUsed"
  | "tenantSummary"
  | "platformGrantOf"
  | "sessionCreate"
  | "sessionGet"
  | "sessionTouch"
  | "sessionDelete"
  | "sessionPerson"
  | "settingsGet"
  | "settingsPut"
  | "platformGrantForEmail"
  | "withEmailLock"
>;

export interface ServerOptions {
  config: { nodeEnv: string; tls?: TlsConfig; auth: AuthConfig };
  db: ServerDb;
  logger: Logger;
  /** The clock for sessions and sign-in (tests inject one). */
  now?: () => Date;
  /** Keycloak's OIDC endpoints (tests inject a fake). */
  oidc?: Oidc;
  /** Extra routes registered after the built-in ones (tests only). */
  routes?: (app: FastifyInstance) => void | Promise<void>;
  /** The reviewed "none" list; defaults to NO_AUDIT_ROUTES (tests pass their own). */
  noAuditRoutes?: readonly NoAuditRoute[];
  /** Users, roles and sites (F-31): the broker and the invitation limits. */
  users?: { broker?: BrokerClient; ratePerPersonHour?: number; maxOutstanding?: number };
  /** Live events (F-09): the bus (default: in memory, for tests) and the socket timings. */
  live?: { bus?: LiveBus; timings?: Partial<LiveTimings> };
  /**
   * Robots and enrollment (F-07): the signer (default: missing, so enrollment and
   * token issue answer 503 unless a test injects one), the robot hostname put in
   * tokens, and the enrollment rate per client address and minute.
   */
  robots?: {
    signer?: SignerOrMissing;
    hostname?: string;
    ratePerMin?: number;
    /** F-18a: the platform signing key (default: missing, so dispatch answers 503). */
    signingKey?: SigningKeyOrMissing;
  };
  /**
   * Object storage for signed capture links (F-12 §9); absent, `fileUrl` is
   * null (test harnesses need no object store).
   */
  objectStore?: ObjectStoreConfig | undefined;
  /** Map imports (F-13 §6): the largest point cloud a signed upload accepts (default 64 MiB). */
  maps?: { maxPcdBytes?: number };
  /** Leg lookups (F-16 §7): the decoded-tables cache (tests pass their own). */
  routeLegs?: RouteLegOptions;
  /** Route plans (F-16 §8): the pending-job caps (defaults 10 and 6). */
  routePlans?: PlanCaps;
}

export interface Lifecycle {
  shuttingDown: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    lifecycle: Lifecycle;
    /** The live-event hub (F-09): closes a session's sockets when `api` ends the session. */
    live: LiveHub;
  }
}

export async function buildServer({
  config,
  db,
  logger,
  routes,
  noAuditRoutes,
  now = () => new Date(),
  oidc,
  users = {},
  live = {},
  robots = {},
  objectStore,
  maps = {},
  routeLegs = {},
  routePlans,
}: ServerOptions): Promise<FastifyInstance> {
  const options = {
    // Exactly one trusted hop: Nginx, which overwrites X-Forwarded-For.
    trustProxy: trustNginxHop,
    genReqId,
    // genReqId reads and validates X-Request-Id itself.
    requestIdHeader: false as const,
    requestIdLogLabel: "request_id",
    loggerInstance: logger,
    // One line per request is written by the request-id plugin instead.
    disableRequestLogging: true,
    // A schema with additionalProperties: false refuses unknown properties
    // instead of silently dropping them (Fastify's default), so strict bodies
    // are strict (F-04 §9).
    ajv: { customOptions: { removeAdditional: false } },
    ...(config.tls
      ? { https: { key: config.tls.key, cert: config.tls.cert, minVersion: "TLSv1.3" as const } }
      : {}),
  };
  // With `https` set, Fastify serves HTTPS; only the raw server's type differs,
  // which this code never touches.
  const app = Fastify(options as FastifyHttpOptions<Server>) as unknown as FastifyInstance;

  app.decorate("lifecycle", { shuttingDown: false });
  // One bus for the hub and the routes that publish (F-07).
  const bus = live.bus ?? new MemoryLiveBus(encodeLiveEvent);
  const hub = new LiveHub(bus, logger);
  hub.start();
  app.decorate("live", hub);
  // Sockets close before the server stops; the bus belongs to the caller.
  app.addHook("preClose", (done) => {
    hub.closeAll();
    done();
  });

  await app.register(requestIdPlugin);
  await app.register(problemPlugin);
  await app.register(routeRegistryPlugin, noAuditRoutes === undefined ? {} : { noAuditRoutes });
  await app.register(openapiPlugin, { serveDocument: config.nodeEnv === "development" });
  await app.register(rateLimitPlugin);
  const { auth } = config;
  const lifetimes = {
    sessionIdleS: auth.sessionIdleS,
    sessionMaxS: auth.sessionMaxS,
    mfaMaxAgeS: auth.mfaMaxAgeS,
  };
  await app.register(fastifyWebsocket, { options: { maxPayload: MAX_MESSAGE_BYTES } });
  await app.register(authenticatePlugin, { db, publicOrigin: auth.publicOrigin, lifetimes, now });
  await app.register(
    healthRoutes({ ping: () => db.ping(), isShuttingDown: () => app.lifecycle.shuttingDown }),
  );
  const oidcClient =
    oidc ??
    createOidc({
      publicOrigin: auth.publicOrigin,
      internalUrl: auth.oidcInternalUrl,
      clientSecret: auth.consoleClientSecret,
    });
  await app.register(authRoutes({ db, oidc: oidcClient, config: auth, now }));
  await app.register(meRoutes({ db, now }));
  await app.register(
    liveRoutes({
      db,
      hub,
      publicOrigin: auth.publicOrigin,
      lifetimes,
      now,
      ...(live.timings ? { timings: live.timings } : {}),
    }),
  );
  await app.register(siteRoutes());
  await app.register(peopleRoutes({ db, broker: users.broker ?? NO_BROKER, logger }));
  await app.register(sitePeopleRoutes());
  await app.register(
    invitationRoutes({
      db,
      broker: users.broker ?? NO_BROKER,
      limit: createInvitationLimit(users.ratePerPersonHour ?? 30, now),
      maxOutstanding: users.maxOutstanding ?? 500,
      publicOrigin: auth.publicOrigin,
      now,
      logger,
    }),
  );
  // F-39: the super admin's tenant routes, through the broker. With NO_BROKER
  // every call answers 503.
  await app.register(
    platformTenantRoutes({
      db,
      broker: users.broker ?? NO_BROKER,
      limit: createInvitationLimit(PLATFORM_ACTIONS_PER_HOUR, now),
      logger,
    }),
  );
  // F-07: robots, enrollment tokens and enrollment.
  const signer = robots.signer ?? { missing: "no robot CA configured" };
  await app.register(robotRoutes({ bus, now }));
  await app.register(commandRoutes({ bus, now }));
  await app.register(sensorKitRoutes({ bus, now }));
  await app.register(fleetRoutes());
  const fileLinks = objectStore ? fileSigner(objectStore, { now }) : undefined;
  await app.register(captureRoutes({ signer: fileLinks }));
  // F-13: map imports, maps and versions.
  await app.register(
    mapRoutes({
      signer: fileLinks,
      maxPcdBytes: maps.maxPcdBytes ?? DEFAULT_MAP_MAX_PCD_BYTES,
      bus,
      now,
    }),
  );
  // F-15a: the map editor's drafts, publishes and handovers.
  await app.register(mapEditorRoutes());
  await app.register(robotReviewRoutes());
  await app.register(poiRoutes());
  // F-16: leg lookups from a version's travel tables.
  // F-17a: the leg lookups and the routes share one cache of decoded tables.
  const tables = routeLegs.cache ?? new TablesCache();
  await app.register(routeLegRoutes({ ...routeLegs, cache: tables }));
  await app.register(routePlanRoutes(routePlans === undefined ? {} : { caps: routePlans }));
  // F-17a: routes, their drafts, versions and validity.
  await app.register(routeRoutes({ bus, tables, now }));
  await app.register(dispatchRoutes({ bus, tables, signingKey: robots.signingKey, now }));
  // F-14a: the live map's positions read.
  await app.register(liveMapRoutes());
  await app.register(historyRoutes());
  await app.register(
    robotTokenRoutes({ signer, hostname: robots.hostname ?? "robots.localhost:8443", now }),
  );
  await app.register(
    enrollmentRoutes({
      db,
      signer,
      bus,
      ratePerMin: robots.ratePerMin ?? 30,
      now,
      signingKey: robots.signingKey,
    }),
  );
  // An async wrapper, so an error thrown while registering routes (such as a
  // missing config.audit) rejects buildServer instead of escaping the loader.
  if (routes) await app.register(async (child) => routes(child));
  return app;
}
