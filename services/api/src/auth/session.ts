/**
 * Sessions (F-04, Technical Plan §1–§2). `sessionFromTokens` turns Keycloak's
 * tokens into a session, a step-up or a refusal; the callback and the API
 * tests share it (the tests with `humanagi-test` and no nonce). The session row
 * stores verified claims only; no token is kept.
 */
import { createHash } from "node:crypto";
import { isTenantRole, type Grant } from "@humanagi/shared/access";
import type { Lifetimes } from "../config.js";
import type { Db } from "../db/index.js";
import type { Intent } from "./login-cookie.js";
import {
  decideOutcome,
  decideSoFar,
  type OrgClaim,
  type Outcome,
  type OutcomeFacts,
} from "./outcome.js";
import {
  IdpUnavailable,
  isLevel2,
  randomToken,
  SKEW_S,
  TokenInvalid,
  type IdClaims,
  type Oidc,
} from "./oidc.js";
import type { SignInRefusal } from "@humanagi/shared/access";

export const SESSION_COOKIE = "__Host-hf_session";
/** `last_active_at` is written at most this often per session (§1). */
export const TOUCH_EVERY_S = 60;

export type SessionDb = Pick<
  Db,
  "tx" | "resolveTenant" | "upsertPerson" | "personCodeUsed" | "platformGrantOf" | "sessionCreate"
>;

export interface SessionDeps {
  db: SessionDb;
  oidc: Pick<Oidc, "verify">;
  now: () => Date;
  lifetimes: Lifetimes;
  requestId: string;
  warn?: (obj: object, msg: string) => void;
}

export interface Expected {
  clientId: string;
  /** The login cookie's nonce; absent for test tokens. */
  nonce?: string;
  /** The sign-in's start (epoch seconds); absent for test tokens. */
  startedAt?: number;
  mfaRequested: boolean;
  intent: Intent;
  org?: string | null;
  /** Set on the step-up leg: the first leg's person and organization. */
  stepUpOf?: { personId: string; orgAlias: string | null } | null;
}

/** The session a sign-in would create. */
export interface PendingSession {
  personId: string;
  authority: "platform" | "tenant";
  tenantId: string | null;
  orgAlias: string | null;
  kcSid: string;
  stepUpAt: Date | null;
  /** The membership is `invited`: creating the session activates it (F-31 §7). */
  activateInvitation?: boolean;
}

export type FromTokens =
  | { kind: "session"; cookie: string; idHash: Buffer; session: PendingSession }
  | {
      kind: "step-up";
      person: string;
      org: string | null;
      loginHint: string | null;
      /** What the session would be without the second factor (the API tests create it). */
      pending: PendingSession;
    }
  | { kind: "refused"; reason: SignInRefusal };

export const hashSessionId = (cookie: string): Buffer =>
  createHash("sha256").update(cookie).digest();

/** A short hash for logs: never the cookie, the subject or Keycloak's sid itself (§12). */
export const logHash = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex").slice(0, 16);

/**
 * Creates the session row with the API's clock; returns the cookie value. An
 * invited membership is activated first, in its own audited tenant
 * transaction (F-31 §7): the sign-in that creates the session accepts the
 * invitation, after the second factor where one is needed.
 */
export async function createSession(
  db: Pick<Db, "sessionCreate" | "tx">,
  pending: PendingSession,
  now: Date,
  lifetimes: Lifetimes,
  requestId: string = `signin-${randomToken()}`,
): Promise<{ cookie: string; idHash: Buffer }> {
  const { activateInvitation, ...session } = pending;
  if (activateInvitation === true && session.tenantId !== null) {
    await db.tx(
      {
        tenantId: session.tenantId,
        requestId,
        personId: session.personId,
        actor: { kind: "person" },
      },
      async (q) => {
        const rows = await q.query<{ id: string }>(
          `UPDATE app.memberships
           SET status = 'active', invitation_id = NULL, invited_until = NULL, code_voided_at = NULL
           WHERE person_id = $1 AND status = 'invited'
           RETURNING id`,
          [session.personId],
        );
        const id = rows[0]?.id;
        if (id !== undefined) {
          q.audit({
            action: "users.membership.activated",
            target: { kind: "membership", id },
            details: { person_id: session.personId },
          });
        }
      },
    );
  }
  const cookie = randomToken();
  const idHash = hashSessionId(cookie);
  await db.sessionCreate({
    idHash,
    ...session,
    now,
    expiresAt: new Date(now.getTime() + lifetimes.sessionMaxS * 1000),
  });
  return { cookie, idHash };
}

function refusedOrThrow(out: Outcome): FromTokens {
  if (out.kind !== "refused") throw new Error(`outcome ${out.kind} before every fact was read`);
  return out;
}

/**
 * The membership and grants for the outcome table. Grants are read from
 * `role_grants` directly, not `app.current_grants()` (active memberships
 * only), so the step-up decision sees an invitee's pending tenant_admin grant
 * (F-31 §7).
 */
async function tenantFacts(
  deps: SessionDeps,
  tenantId: string,
  personId: string,
  now: Date,
): Promise<{ membership: string | null; invitationExpired: boolean; grants: Grant[] }> {
  return deps.db.tx(
    { tenantId, requestId: deps.requestId, personId, actor: { kind: "person" } },
    async (q) => {
      const m = await q.query<{ status: string; invited_until?: Date | null }>(
        "SELECT status, invited_until FROM app.memberships WHERE person_id = $1",
        [personId],
      );
      const g = await q.query<{ role: string; site_id: string | null }>(
        "SELECT role, site_id FROM app.role_grants WHERE person_id = $1",
        [personId],
      );
      const grants = g.flatMap((r) =>
        isTenantRole(r.role) ? [{ role: r.role, siteId: r.site_id }] : [],
      );
      const until = m[0]?.invited_until ?? null;
      return {
        membership: m[0]?.status ?? null,
        invitationExpired: until !== null && until.getTime() <= now.getTime(),
        grants,
      };
    },
  );
}

export async function sessionFromTokens(
  deps: SessionDeps,
  tokens: { idToken: string },
  expected: Expected,
): Promise<FromTokens> {
  const facts: OutcomeFacts = { loginValid: true, keycloakError: false, exchanged: true };
  let claims: IdClaims | undefined;
  try {
    const verifyOpts = { clientId: expected.clientId, now: deps.now() };
    claims = await deps.oidc.verify(
      tokens.idToken,
      expected.nonce === undefined ? verifyOpts : { ...verifyOpts, nonce: expected.nonce },
    );
    facts.tokenValid = true;
  } catch (err) {
    if (err instanceof IdpUnavailable) facts.exchanged = false;
    else if (err instanceof TokenInvalid) facts.tokenValid = false;
    else throw err;
  }
  facts.fresh =
    expected.startedAt === undefined ||
    (claims?.authTime != null && claims.authTime >= expected.startedAt - SKEW_S);
  let out = decideSoFar(facts);
  if (out !== null || claims === undefined) return refusedOrThrow(out ?? decideOutcome(facts));

  // §2 step 5: resolve the person; a pending one-time code is used now, whatever the outcome.
  const now = deps.now();
  const { personId, codeExpiresAt } = await deps.db.upsertPerson(
    claims.sub,
    claims.name,
    claims.email,
  );
  facts.codeExpired = codeExpiresAt !== null && codeExpiresAt.getTime() <= now.getTime();
  if (codeExpiresAt !== null && !facts.codeExpired) await deps.db.personCodeUsed(personId);

  const level2 = expected.mfaRequested && isLevel2(claims.acr);
  if (level2 && !claims.amr.includes("otp")) {
    deps.warn?.(
      { event: "auth.amr_without_otp", acr: claims.acr },
      "level-2 token without otp in amr",
    );
  }
  const orgAlias = claims.orgs.length === 1 ? (claims.orgs[0] as OrgClaim).alias : null;
  const stepUpOf = expected.stepUpOf ?? null;
  Object.assign(facts, {
    mfaRequested: expected.mfaRequested,
    level2,
    stepUpMismatch:
      stepUpOf !== null && (stepUpOf.personId !== personId || stepUpOf.orgAlias !== orgAlias),
    intent: expected.intent,
    requestedOrg: expected.org ?? null,
    steppedUp: stepUpOf !== null,
  } satisfies Partial<OutcomeFacts>);
  out = decideSoFar(facts);
  if (out !== null) return refusedOrThrow(out);

  let tenantId: string | null = null;
  if (expected.intent === "platform") {
    facts.platformGrant = await deps.db.platformGrantOf(personId);
  } else {
    facts.orgs = claims.orgs;
    out = decideSoFar(facts);
    if (out !== null) return refusedOrThrow(out);
    const org = claims.orgs[0] as OrgClaim;
    const resolved = org.id === null ? null : await deps.db.resolveTenant(org.id);
    facts.tenantStatus = resolved?.status ?? null;
    out = decideSoFar(facts);
    if (out !== null) return refusedOrThrow(out);
    tenantId = (resolved as { tenantId: string }).tenantId;
    Object.assign(facts, await tenantFacts(deps, tenantId, personId, now));
  }

  out = decideOutcome(facts);
  if (out.kind === "refused") return out;
  const pending: PendingSession = {
    personId,
    authority: out.kind === "platform" ? "platform" : "tenant",
    tenantId: out.kind === "platform" ? null : tenantId,
    orgAlias: out.kind === "platform" ? null : orgAlias,
    kcSid: claims.sid,
    stepUpAt: level2 ? now : null,
    ...(out.kind !== "platform" && facts.membership === "invited"
      ? { activateInvitation: true }
      : {}),
  };
  if (out.kind === "step-up") {
    return {
      kind: "step-up",
      person: personId,
      org: orgAlias,
      loginHint: claims.preferredUsername,
      pending,
    };
  }
  const created = await createSession(deps.db, pending, now, deps.lifetimes, deps.requestId);
  return { kind: "session", ...created, session: pending };
}

/** Whether a session row has ended (§1): idle too long or past its maximum. */
export function sessionEnded(
  row: { lastActiveAt: Date; expiresAt: Date },
  now: Date,
  lifetimes: Lifetimes,
): boolean {
  return (
    now.getTime() >= row.expiresAt.getTime() ||
    now.getTime() - row.lastActiveAt.getTime() > lifetimes.sessionIdleS * 1000
  );
}

/** Whether the second factor still counts (§3). */
export function mfaFresh(stepUpAt: Date | null, now: Date, lifetimes: Lifetimes): boolean {
  return stepUpAt !== null && now.getTime() - stepUpAt.getTime() <= lifetimes.mfaMaxAgeS * 1000;
}
