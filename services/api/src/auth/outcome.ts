/**
 * The callback's outcome table (F-04, Technical Plan §2) as one pure function.
 * Rows are checked in the order of the table; the first that matches decides.
 * The facts a later row needs are read only when no earlier row has matched,
 * so they are optional here; a row that needs a missing fact throws (a bug in
 * the caller, never a sign-in outcome).
 */
import type { Grant, SignInRefusal } from "@humanagi/shared/access";
import type { Intent } from "./login-cookie.js";

export interface OrgClaim {
  alias: string;
  /** The organization ID; null when the claim carries only the alias. */
  id: string | null;
}

export interface OutcomeFacts {
  /** The login cookie was present, valid and matched the posted `state`. */
  loginValid: boolean;
  /** Keycloak's form post carried `error`. */
  keycloakError?: boolean;
  /** The authorization code was exchanged (false: Keycloak unreachable or refused it). */
  exchanged?: boolean;
  /** The ID token verified (signature, issuer, audience, nonce, expiry). */
  tokenValid?: boolean;
  /** `auth_time` is no earlier than this sign-in's start, less the skew. */
  fresh?: boolean;
  /** A one-time code is pending and past its expiry. */
  codeExpired?: boolean;
  /** This leg sent `acr_values=mfa`. */
  mfaRequested?: boolean;
  /** The token is level 2 and this leg asked for it. */
  level2?: boolean;
  /** This is the step-up leg, and its person or organization differs from the first leg's. */
  stepUpMismatch?: boolean;
  intent?: Intent;
  /** The `org` asked for (`intent=tenant`). */
  requestedOrg?: string | null;
  platformGrant?: boolean;
  orgs?: readonly OrgClaim[];
  /** The tenant of the one organization: null when unknown. */
  tenantStatus?: string | null;
  /** The person's membership status in that tenant: null when there is none. */
  membership?: string | null;
  /** An `invited` membership is past its `invited_until` (F-31 §7). */
  invitationExpired?: boolean;
  grants?: readonly Grant[];
  /** This sign-in has already made its one step-up. */
  steppedUp?: boolean;
}

export type Outcome =
  | { kind: "refused"; reason: SignInRefusal }
  | { kind: "platform" }
  | { kind: "tenant"; org: OrgClaim }
  /** A tenant admin without a second factor: ask Keycloak for the OTP, then decide again. */
  | { kind: "step-up" };

/** A row needs a fact the caller has not read yet. */
export class MissingFact extends Error {
  override name = "MissingFact";
}

function need<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new MissingFact(`outcome: fact ${name} is required at this row`);
  return value;
}

/**
 * The outcome if the facts read so far decide it, else null. The caller reads
 * the next facts only when this is null, so no fact is read for a sign-in an
 * earlier row has already refused.
 */
export function decideSoFar(f: OutcomeFacts): Outcome | null {
  try {
    return decideOutcome(f);
  } catch (err) {
    if (err instanceof MissingFact) return null;
    throw err;
  }
}

const refuse = (reason: SignInRefusal): Outcome => ({ kind: "refused", reason });

export function decideOutcome(f: OutcomeFacts): Outcome {
  if (!f.loginValid) return refuse("login_expired");
  if (need(f.keycloakError, "keycloakError")) return refuse("login_error");
  if (!need(f.exchanged, "exchanged")) return refuse("idp_unavailable");
  if (!need(f.tokenValid, "tokenValid")) return refuse("login_error");
  if (!need(f.fresh, "fresh")) return refuse("stale_authentication");
  if (need(f.codeExpired, "codeExpired")) return refuse("code_expired");
  const level2 = need(f.level2, "level2");
  if (need(f.mfaRequested, "mfaRequested") && !level2) return refuse("step_up_failed");
  if (need(f.stepUpMismatch, "stepUpMismatch")) return refuse("step_up_mismatch");

  const intent = need(f.intent, "intent");
  if (intent === "platform") {
    return need(f.platformGrant, "platformGrant")
      ? { kind: "platform" }
      : refuse("no_platform_access");
  }

  const orgs = need(f.orgs, "orgs");
  const org = orgs[0];
  if (org === undefined) return refuse("no_organization");
  if (orgs.length > 1) return refuse("ambiguous_organization");
  if (intent === "tenant" && org.alias !== need(f.requestedOrg, "requestedOrg")) {
    return refuse("organization_mismatch");
  }
  if (need(f.tenantStatus, "tenantStatus") !== "active") return refuse("tenant_unavailable");
  // F-31 §7: an invited membership signs in (and is activated at session
  // creation) until its invitation expires.
  const membership = need(f.membership, "membership");
  if (membership === "invited" && need(f.invitationExpired, "invitationExpired")) {
    return refuse("invitation_expired");
  }
  if (membership !== "active" && membership !== "invited") return refuse("no_membership");

  const isAdmin = need(f.grants, "grants").some((g) => g.role === "tenant_admin");
  if (isAdmin && !level2) {
    // A step-up leg always sends acr_values=mfa, so a second leg below level 2
    // was refused above; reaching here twice is a bug.
    if (need(f.steppedUp, "steppedUp")) throw new Error("outcome: a second step-up in one sign-in");
    return { kind: "step-up" };
  }
  return { kind: "tenant", org };
}
