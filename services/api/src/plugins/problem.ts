/**
 * Errors as application/problem+json (RFC 9457) with a stable URN type and the
 * request ID (CLAUDE.md §5.3). 5xx responses carry a fixed sentence, never the
 * error's message, so SQL and secrets never reach a client (rule 15).
 */
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { OutcomeUnrecorded } from "../audit/outside-effect.js";
import { BrokerTimeout, BrokerUnavailable } from "../provision/broker-client.js";
import { InviteeRefused } from "../provision/invitee.js";
import {
  AuditEntryInvalid,
  AuditMissing,
  AuditWriteFailed,
  CommitOutcomeUnknown,
  isLastAdminError,
  isRetryableDbError,
  isTenantContextError,
  LockPoolBusy,
  TransactionControlRefused,
} from "../db/errors.js";

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export const PROBLEM_TYPES = {
  "not-found": { type: "urn:humanagi:problem:not-found", title: "Not found", status: 404 },
  validation: { type: "urn:humanagi:problem:validation", title: "Invalid request", status: 400 },
  "bad-request": { type: "urn:humanagi:problem:bad-request", title: "Bad request", status: 400 },
  internal: { type: "urn:humanagi:problem:internal", title: "Internal error", status: 500 },
  "service-unavailable": {
    type: "urn:humanagi:problem:service-unavailable",
    title: "Service unavailable",
    status: 503,
  },
  "rate-limited": {
    type: "urn:humanagi:problem:rate-limited",
    title: "Too many requests",
    status: 429,
  },
  // Sign-in and sessions (F-04, Technical Plan §4).
  unauthenticated: {
    type: "urn:humanagi:problem:unauthenticated",
    title: "Sign-in required",
    status: 401,
  },
  "wrong-authority": {
    type: "urn:humanagi:problem:wrong-authority",
    title: "Wrong kind of session",
    status: 403,
  },
  "step-up-required": {
    type: "urn:humanagi:problem:step-up-required",
    title: "Second factor required",
    status: 403,
  },
  "cross-site": {
    type: "urn:humanagi:problem:cross-site",
    title: "Cross-site request",
    status: 403,
  },
  forbidden: { type: "urn:humanagi:problem:forbidden", title: "Not allowed", status: 403 },
  "session-changed": {
    type: "urn:humanagi:problem:session-changed",
    title: "Session changed",
    status: 409,
  },
  // Users, roles and sites (F-31, Technical Plan §6).
  "last-admin": {
    type: "urn:humanagi:problem:last-admin",
    title: "The tenant needs an active tenant admin",
    status: 409,
  },
  "site-in-use": { type: "urn:humanagi:problem:site-in-use", title: "Site in use", status: 409 },
  // Robot commands (F-08 §7).
  "command-not-queued": {
    type: "urn:humanagi:problem:command-not-queued",
    title: "Command not queued",
    status: 503,
  },
  "command-id-conflict": {
    type: "urn:humanagi:problem:command-id-conflict",
    title: "Command ID already used for another request",
    status: 409,
  },
  "name-taken": { type: "urn:humanagi:problem:name-taken", title: "Name taken", status: 409 },
  "already-member": {
    type: "urn:humanagi:problem:already-member",
    title: "Already a member",
    status: 409,
  },
  "member-suspended": {
    type: "urn:humanagi:problem:member-suspended",
    title: "Member suspended",
    status: 409,
  },
  "pending-elsewhere": {
    type: "urn:humanagi:problem:pending-elsewhere",
    title: "Invitation pending elsewhere",
    status: 409,
  },
  "invitation-limit": {
    type: "urn:humanagi:problem:invitation-limit",
    title: "Too many pending invitations",
    status: 409,
  },
  "invitation-in-progress": {
    type: "urn:humanagi:problem:invitation-in-progress",
    title: "Invitation in progress",
    status: 409,
  },
  "invite-needs-admin": {
    type: "urn:humanagi:problem:invite-needs-admin",
    title: "A tenant admin must invite this person",
    status: 403,
  },
  "email-domain-not-allowed": {
    type: "urn:humanagi:problem:email-domain-not-allowed",
    title: "Email domain not allowed",
    status: 403,
  },
  "not-on-self": {
    type: "urn:humanagi:problem:not-on-self",
    title: "Not on yourself",
    status: 403,
  },
  // Console tenant provisioning (F-39, Technical Plan §3–§4).
  "alias-taken": { type: "urn:humanagi:problem:alias-taken", title: "Alias taken", status: 409 },
  "tenant-exists": {
    type: "urn:humanagi:problem:tenant-exists",
    title: "Tenant already exists",
    status: 409,
  },
  "domains-differ": {
    type: "urn:humanagi:problem:domains-differ",
    title: "Email domains differ",
    status: 409,
  },
  "domain-taken": {
    type: "urn:humanagi:problem:domain-taken",
    title: "Email domain taken",
    status: 409,
  },
  "tenant-has-admins": {
    type: "urn:humanagi:problem:tenant-has-admins",
    title: "Tenant already has an admin",
    status: 409,
  },
  "tenant-not-active": {
    type: "urn:humanagi:problem:tenant-not-active",
    title: "Tenant not active",
    status: 409,
  },
  "provisioning-in-progress": {
    type: "urn:humanagi:problem:provisioning-in-progress",
    title: "Tenant setup in progress",
    status: 409,
  },
  "provisioning-unavailable": {
    type: "urn:humanagi:problem:provisioning-unavailable",
    title: "Tenant setup unavailable",
    status: 503,
  },
  "provisioning-timeout": {
    type: "urn:humanagi:problem:provisioning-timeout",
    title: "Tenant setup timed out",
    status: 504,
  },
  // Robots and enrollment (F-07, Technical Plan §5; plan item 18).
  "robot-serial-taken": {
    type: "urn:humanagi:problem:robot-serial-taken",
    title: "Robot serial number in use",
    status: 409,
  },
  "robot-name-taken": {
    type: "urn:humanagi:problem:robot-name-taken",
    title: "Robot name in use",
    status: 409,
  },
  "robot-retired": {
    type: "urn:humanagi:problem:robot-retired",
    title: "Robot retired",
    status: 409,
  },
  // F-11 (Technical Plan §6): attaching and detaching sensor kits.
  "assignment-not-current": {
    type: "urn:humanagi:problem:assignment-not-current",
    title: "Sensor kit withdrawn",
    status: 409,
  },
  "already-attached": {
    type: "urn:humanagi:problem:already-attached",
    title: "Sensor kit attached to another robot",
    status: 409,
  },
  "robot-has-kit": {
    type: "urn:humanagi:problem:robot-has-kit",
    title: "Robot already has a sensor kit",
    status: 409,
  },
  "kit-model-mismatch": {
    type: "urn:humanagi:problem:kit-model-mismatch",
    title: "Sensor kit does not fit this robot model",
    status: 409,
  },
  "not-attached": {
    type: "urn:humanagi:problem:not-attached",
    title: "Robot has no sensor kit",
    status: 409,
  },
  "enrollment-token-invalid": {
    type: "urn:humanagi:problem:enrollment-token-invalid",
    title: "Enrollment token not valid",
    status: 401,
  },
  "enrollment-token-expired": {
    type: "urn:humanagi:problem:enrollment-token-expired",
    title: "Enrollment token expired",
    status: 409,
  },
  "enrollment-token-used": {
    type: "urn:humanagi:problem:enrollment-token-used",
    title: "Enrollment token already used",
    status: 409,
  },
  "enrollment-token-cancelled": {
    type: "urn:humanagi:problem:enrollment-token-cancelled",
    title: "Enrollment token cancelled",
    status: 409,
  },
  "csr-invalid": {
    type: "urn:humanagi:problem:csr-invalid",
    title: "Certificate request not valid",
    status: 400,
  },
  "key-type-unsupported": {
    type: "urn:humanagi:problem:key-type-unsupported",
    title: "Key type not supported",
    status: 400,
  },
  "enrollment-unavailable": {
    type: "urn:humanagi:problem:enrollment-unavailable",
    title: "Enrollment unavailable",
    status: 503,
  },
  // F-13 (§2, §3, §10): map imports and versions.
  "map-import-refused": {
    type: "urn:humanagi:problem:map-import-refused",
    title: "Map import refused",
    status: 422,
  },
  "import-in-progress": {
    type: "urn:humanagi:problem:import-in-progress",
    title: "Map import in progress",
    status: 409,
  },
  "already-current": {
    type: "urn:humanagi:problem:already-current",
    title: "Already the current version",
    status: 409,
  },
  // F-15a (Technical Plan §14): the map editor's drafts, publishes and handovers.
  "draft-taken-over": {
    type: "urn:humanagi:problem:draft-taken-over",
    title: "The draft was taken over",
    status: 409,
  },
  "draft-revision-stale": {
    type: "urn:humanagi:problem:draft-revision-stale",
    title: "The draft changed",
    status: 409,
  },
  "draft-publishing": {
    type: "urn:humanagi:problem:draft-publishing",
    title: "The draft is being published",
    status: 409,
  },
  "draft-not-ready": {
    type: "urn:humanagi:problem:draft-not-ready",
    title: "The version isn't ready to edit",
    status: 409,
  },
  "lease-required": {
    type: "urn:humanagi:problem:lease-required",
    title: "Hold the draft first",
    status: 409,
  },
  "map-changed": {
    type: "urn:humanagi:problem:map-changed",
    title: "The map changed",
    status: 409,
  },
  "map-not-current": {
    type: "urn:humanagi:problem:map-not-current",
    title: "Not the site's current map",
    status: 409,
  },
  "route-tables-pending": {
    type: "urn:humanagi:problem:route-tables-pending",
    title: "Travel tables are being built",
    status: 409,
  },
  "graph-too-large": {
    type: "urn:humanagi:problem:graph-too-large",
    title: "The route graph is too large to plan on",
    status: 422,
  },
  "route-tables-failed": {
    type: "urn:humanagi:problem:route-tables-failed",
    title: "Travel tables could not be built",
    status: 422,
  },
  // F-17a (TP §6): routes, their drafts and publishing.
  "route-name-taken": {
    type: "urn:humanagi:problem:route-name-taken",
    title: "Another route has that name",
    status: 409,
  },
  "route-has-versions": {
    type: "urn:humanagi:problem:route-has-versions",
    title: "The route has published versions",
    status: 409,
  },
  "route-published": {
    type: "urn:humanagi:problem:route-published",
    title: "The draft was published",
    status: 409,
  },
  "legs-mismatch": {
    type: "urn:humanagi:problem:legs-mismatch",
    title: "The legs changed",
    status: 409,
  },
  "unknown-node": {
    type: "urn:humanagi:problem:unknown-node",
    title: "Node not in this map version",
    status: 422,
  },
  "unknown-robot-model": {
    type: "urn:humanagi:problem:unknown-robot-model",
    title: "Unknown robot model",
    status: 422,
  },
  "poi-not-in-version": {
    type: "urn:humanagi:problem:poi-not-in-version",
    title: "Point of interest not in this map version",
    status: 422,
  },
  "duplicate-stop": {
    type: "urn:humanagi:problem:duplicate-stop",
    title: "A stop is listed twice",
    status: 422,
  },
  "pair-not-in-stops": {
    type: "urn:humanagi:problem:pair-not-in-stops",
    title: "An order pair names a point of interest that is not a stop",
    status: 422,
  },
  "invalid-via": {
    type: "urn:humanagi:problem:invalid-via",
    title: "Invalid via-point",
    status: 422,
  },
  "via-without-lock": {
    type: "urn:humanagi:problem:via-without-lock",
    title: "Via-points need a locked leg",
    status: 422,
  },
  "pairs-with-locks": {
    type: "urn:humanagi:problem:pairs-with-locks",
    title: "Order pairs can't be combined with locks",
    status: 422,
  },
  "order-has-cycle": {
    type: "urn:humanagi:problem:order-has-cycle",
    title: "The order pairs form a cycle",
    status: 422,
  },
  "too-many-pending-plans": {
    type: "urn:humanagi:problem:too-many-pending-plans",
    title: "Too many route plans waiting",
    status: 429,
  },
  "planning-busy": {
    type: "urn:humanagi:problem:planning-busy",
    title: "Planning is busy; try again",
    status: 429,
  },
  "findings-block": {
    type: "urn:humanagi:problem:findings-block",
    title: "Findings block publishing",
    status: 422,
  },
  "old-zones-unacknowledged": {
    type: "urn:humanagi:problem:old-zones-unacknowledged",
    title: "The old map's zones aren't acknowledged",
    status: 409,
  },
  "handover-refused": {
    type: "urn:humanagi:problem:handover-refused",
    title: "Map not given to the robot",
    status: 422,
  },
  // F-18a (design §5, §7): a route dispatch refused by a check (errors[] carry
  // the codes in check order), a robot already on a run, a repeated request ID
  // with another body, and no signing key installed.
  "dispatch-refused": {
    type: "urn:humanagi:problem:dispatch-refused",
    title: "Route not dispatched",
    status: 422,
  },
  "run-active": {
    type: "urn:humanagi:problem:run-active",
    title: "Robot already on a run",
    status: 409,
  },
  "dispatch-request-conflict": {
    type: "urn:humanagi:problem:dispatch-request-conflict",
    title: "Dispatch request ID reused with another request",
    status: 409,
  },
  "signing-unavailable": {
    type: "urn:humanagi:problem:signing-unavailable",
    title: "Dispatch unavailable",
    status: 503,
  },
  // F-15b (plan item 11): a save from an editor older than POIs, or its POIs carry no capture
  // settings, or settings for a slot no aim step captures (F-15d).
  "draft-outdated-editor": {
    type: "urn:humanagi:problem:draft-outdated-editor",
    title: "The editor is older than the draft",
    status: 409,
  },
  // F-15a P5 (design §10): robot reviews.
  "review-outdated": {
    type: "urn:humanagi:problem:review-outdated",
    title: "The draft changed since the review was read",
    status: 409,
  },
  "review-refused": {
    type: "urn:humanagi:problem:review-refused",
    title: "Robot review refused",
    status: 422,
  },
  "map-make-current-replaced": {
    type: "urn:humanagi:problem:map-make-current-replaced",
    title: "Make-current was replaced by rollback",
    status: 409,
  },
  "ground-index-missing": {
    type: "urn:humanagi:problem:ground-index-missing",
    title: "The ground index isn't ready",
    status: 409,
  },
  // F-14a (Technical Plan §5): the positions read.
  "too-many-robots": {
    type: "urn:humanagi:problem:too-many-robots",
    title: "Too many robots",
    status: 400,
  },
  "unknown-map": { type: "urn:humanagi:problem:unknown-map", title: "Unknown map", status: 404 },
  // F-14b (Technical Plan §2): the history reads.
  "period-too-long": {
    type: "urn:humanagi:problem:period-too-long",
    title: "Period too long",
    status: 400,
  },
  "period-out-of-range": {
    type: "urn:humanagi:problem:period-out-of-range",
    title: "Period out of range",
    status: 400,
  },
} as const;

export type ProblemSlug = keyof typeof PROBLEM_TYPES;

export const INTERNAL_DETAIL =
  "An internal error occurred. Quote the request ID when reporting it.";

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  request_id: string;
  errors?: { path: string; message: string }[];
  /** Why a request was refused, each with a stable snake_case code (F-13 §10). */
  reasons?: ProblemReason[];
}

export interface ProblemReason {
  code: string;
  detail: string;
  nodes?: number[];
}

export function problem(
  slug: ProblemSlug,
  requestId: string,
  extra: {
    detail?: string;
    errors?: Problem["errors"];
    status?: number;
    reasons?: ProblemReason[];
  } = {},
): Problem {
  const base = PROBLEM_TYPES[slug];
  return {
    type: base.type,
    title: base.title,
    status: extra.status ?? base.status,
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    request_id: requestId,
    ...(extra.errors === undefined ? {} : { errors: extra.errors }),
    ...(extra.reasons === undefined ? {} : { reasons: extra.reasons }),
  };
}

/** Sends a problem with its status and content type. */
export function sendProblem(reply: FastifyReply, body: Problem): FastifyReply {
  return reply.code(body.status).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** Thrown by the rate limiter (plugins/rate-limit.ts) when a client goes over its limit. */
export class RateLimitedError extends Error {
  override name = "RateLimitedError";
  readonly statusCode = 429;
  constructor(readonly retryAfterSeconds: number) {
    super("Rate limit exceeded");
  }
}

/** A refusal a handler or hook throws; answered as its problem type, with no other detail. */
export class ProblemError extends Error {
  override name = "ProblemError";
  constructor(
    readonly slug: ProblemSlug,
    readonly detail?: string,
    readonly reasons?: ProblemReason[],
  ) {
    super(slug);
  }
}

export const COMMIT_UNKNOWN_DETAIL =
  "The change may or may not have been saved. Check before trying again.";
export const RETRY_DETAIL = "Try again in a moment.";
/** Seconds a client should wait before retrying after a 503 from a busy or lost database. */
export const RETRY_AFTER_S = 2;
/** Seconds to wait after a 503 from a full email-lock pool (F-31 §4). */
export const LOCK_RETRY_AFTER_S = 5;
/** F-39: the console's tenant routes, whose broker errors have their own problem types. */
const PLATFORM_PREFIX = "/v1/platform/";
export const PROVISIONING_TIMEOUT_DETAIL =
  "The setup may still be running. Refresh the list before trying again.";

const AUDIT_ERRORS = [AuditWriteFailed, AuditMissing, AuditEntryInvalid, TransactionControlRefused];

function handleError(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  if ((error as unknown) instanceof ProblemError) {
    const { slug, detail, reasons } = error as unknown as ProblemError;
    return sendProblem(
      reply,
      problem(slug, request.id, {
        ...(detail === undefined ? {} : { detail }),
        ...(reasons === undefined ? {} : { reasons }),
      }),
    );
  }
  // The audit write path (F-05, Technical Plan §9), in this order.
  if ((error as unknown) instanceof CommitOutcomeUnknown) {
    request.log.error(
      { err: error, audit_error: "CommitOutcomeUnknown" },
      "commit outcome unknown",
    );
    return sendProblem(reply, problem("internal", request.id, { detail: COMMIT_UNKNOWN_DETAIL }));
  }
  const cause = (error as unknown) instanceof AuditWriteFailed ? error.cause : error;
  // F-31: the last-admin trigger raises at COMMIT; the change was rolled back.
  if (isLastAdminError(cause)) {
    return sendProblem(reply, problem("last-admin", request.id));
  }
  // F-39 §4: a platform verb timed out in api; the broker may still finish it.
  // Before BrokerUnavailable, its parent class.
  if ((error as unknown) instanceof BrokerTimeout) {
    request.log.warn({ err: error }, "provisioning timed out");
    return sendProblem(
      reply,
      problem("provisioning-timeout", request.id, { detail: PROVISIONING_TIMEOUT_DETAIL }),
    );
  }
  // F-39 §4: the broker is unreachable or its lock pool is full, on a platform
  // route; Retry-After only when the broker gave one.
  if (
    (error as unknown) instanceof BrokerUnavailable &&
    (request.routeOptions.url ?? "").startsWith(PLATFORM_PREFIX)
  ) {
    request.log.warn({ err: error }, "provisioning unavailable; the client may retry");
    const { retryAfter } = error as unknown as BrokerUnavailable;
    if (retryAfter !== undefined) reply.header("Retry-After", String(retryAfter));
    return sendProblem(
      reply,
      problem("provisioning-unavailable", request.id, { detail: RETRY_DETAIL }),
    );
  }
  // F-31 §3–§4: the broker or Keycloak is unavailable, or the outcome with its
  // writes could not be recorded; the console offers Retry.
  if (
    (error as unknown) instanceof BrokerUnavailable ||
    (error as unknown) instanceof OutcomeUnrecorded
  ) {
    request.log.warn({ err: error }, "provisioning unavailable; the client may retry");
    reply.header("Retry-After", String(LOCK_RETRY_AFTER_S));
    return sendProblem(reply, problem("service-unavailable", request.id, { detail: RETRY_DETAIL }));
  }
  if ((error as unknown) instanceof InviteeRefused) {
    return sendProblem(
      reply,
      problem("validation", request.id, { detail: "The email address was refused." }),
    );
  }
  // F-31 §4: too many invitations, reissues or removals at once in this process.
  if ((error as unknown) instanceof LockPoolBusy) {
    reply.header("Retry-After", String(LOCK_RETRY_AFTER_S));
    return sendProblem(reply, problem("service-unavailable", request.id, { detail: RETRY_DETAIL }));
  }
  if (isRetryableDbError(cause)) {
    request.log.warn({ err: error }, "database busy or unreachable; the client may retry");
    reply.header("Retry-After", String(RETRY_AFTER_S));
    return sendProblem(reply, problem("service-unavailable", request.id, { detail: RETRY_DETAIL }));
  }
  const auditError = AUDIT_ERRORS.find((cls) => (error as unknown) instanceof cls);
  if (auditError !== undefined) {
    request.log.error({ err: error, audit_error: auditError.name }, "request failed");
    return sendProblem(reply, problem("internal", request.id, { detail: INTERNAL_DETAIL }));
  }
  if (error instanceof RateLimitedError) {
    // @fastify/rate-limit sets Retry-After itself; F-31's invitation limit does not.
    if (!reply.hasHeader("retry-after")) {
      reply.header("Retry-After", String(error.retryAfterSeconds));
    }
    return sendProblem(
      reply,
      problem("rate-limited", request.id, {
        detail: `Retry after ${error.retryAfterSeconds} s.`,
      }),
    );
  }
  if (error.validation) {
    const context = error.validationContext ?? "request";
    return sendProblem(
      reply,
      problem("validation", request.id, {
        errors: error.validation.map((v) => ({
          path: `${context}${v.instancePath}`,
          message: v.message ?? "is invalid",
        })),
      }),
    );
  }
  // Fastify's own client errors (malformed JSON, unsupported media type, body too
  // large): their messages are the framework's, never user data or secrets.
  const status = error.statusCode ?? 500;
  if (status >= 400 && status < 500 && error.code?.startsWith("FST_")) {
    return sendProblem(
      reply,
      problem("bad-request", request.id, { status, detail: error.message }),
    );
  }
  request.log.error(
    { err: error, ...(isTenantContextError(error) ? { tenant_context_missing: true } : {}) },
    "request failed",
  );
  return sendProblem(reply, problem("internal", request.id, { detail: INTERNAL_DETAIL }));
}

export const problemPlugin = fp(
  (app) => {
    app.setErrorHandler(handleError);
    app.setNotFoundHandler((request, reply) =>
      sendProblem(reply, problem("not-found", request.id)),
    );
  },
  { name: "humanagi-problem" },
);
