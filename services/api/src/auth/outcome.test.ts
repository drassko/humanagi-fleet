import { describe, expect, it } from "vitest";
import { decideOutcome, decideSoFar, type OutcomeFacts } from "./outcome.js";

const ORG = { alias: "plant", id: "org-1" };

/** Facts for a sign-in that reaches the last row: an active member with grants. */
const tenantOk: OutcomeFacts = {
  loginValid: true,
  keycloakError: false,
  exchanged: true,
  tokenValid: true,
  fresh: true,
  codeExpired: false,
  mfaRequested: false,
  level2: false,
  stepUpMismatch: false,
  intent: "auto",
  requestedOrg: null,
  orgs: [ORG],
  tenantStatus: "active",
  membership: "active",
  grants: [{ role: "viewer", siteId: null }],
  steppedUp: false,
};

const refused = (reason: string) => ({ kind: "refused", reason });

describe("the outcome table, row by row (§2)", () => {
  it.each<[string, Partial<OutcomeFacts>, object]>([
    ["login cookie missing or not matching", { loginValid: false }, refused("login_expired")],
    ["Keycloak's error", { keycloakError: true }, refused("login_error")],
    ["Keycloak unreachable or code refused", { exchanged: false }, refused("idp_unavailable")],
    ["an ID token that does not verify", { tokenValid: false }, refused("login_error")],
    ["auth_time older than the sign-in", { fresh: false }, refused("stale_authentication")],
    ["a pending code past its expiry", { codeExpired: true }, refused("code_expired")],
    [
      "a code past its expiry, for the platform too",
      { codeExpired: true, intent: "platform", platformGrant: true },
      refused("code_expired"),
    ],
    [
      "mfa asked, token below level 2",
      { mfaRequested: true, level2: false },
      refused("step_up_failed"),
    ],
    ["a step-up naming someone else", { stepUpMismatch: true }, refused("step_up_mismatch")],
    ["platform with the grant", { intent: "platform", platformGrant: true }, { kind: "platform" }],
    [
      "platform without the grant",
      { intent: "platform", platformGrant: false },
      refused("no_platform_access"),
    ],
    ["no organization claim", { orgs: [] }, refused("no_organization")],
    [
      "no organization claim, whatever the grants",
      { orgs: [], grants: [{ role: "tenant_admin", siteId: null }] },
      refused("no_organization"),
    ],
    [
      "two organizations",
      { orgs: [ORG, { alias: "b", id: "org-2" }] },
      refused("ambiguous_organization"),
    ],
    [
      "intent tenant, another alias",
      { intent: "tenant", requestedOrg: "other" },
      refused("organization_mismatch"),
    ],
    ["unknown organization", { tenantStatus: null }, refused("tenant_unavailable")],
    ["tenant still provisioning", { tenantStatus: "provisioning" }, refused("tenant_unavailable")],
    ["no membership", { membership: null }, refused("no_membership")],
    ["a suspended membership", { membership: "suspended" }, refused("no_membership")],
    // F-31 §7: an invitation signs in until it expires.
    [
      "an invitation still pending",
      { membership: "invited", invitationExpired: false },
      { kind: "tenant", org: ORG },
    ],
    [
      "an expired invitation",
      { membership: "invited", invitationExpired: true },
      refused("invitation_expired"),
    ],
    [
      "an invited tenant admin is stepped up",
      {
        membership: "invited",
        invitationExpired: false,
        grants: [{ role: "tenant_admin", siteId: null }],
      },
      { kind: "step-up" },
    ],
    ["active member without grants", { grants: [] }, { kind: "tenant", org: ORG }],
    ["active member with grants", {}, { kind: "tenant", org: ORG }],
    [
      "a tenant admin without the second factor",
      { grants: [{ role: "tenant_admin", siteId: null }] },
      { kind: "step-up" },
    ],
    [
      "a tenant admin at level 2",
      { grants: [{ role: "tenant_admin", siteId: null }], mfaRequested: true, level2: true },
      { kind: "tenant", org: ORG },
    ],
    [
      "intent tenant, same alias",
      { intent: "tenant", requestedOrg: "plant" },
      { kind: "tenant", org: ORG },
    ],
  ])("%s", (_name, change, expected) => {
    expect(decideOutcome({ ...tenantOk, ...change })).toEqual(expected);
  });

  it("checks rows in order: an earlier row wins", () => {
    expect(decideOutcome({ ...tenantOk, fresh: false, codeExpired: true })).toEqual(
      refused("stale_authentication"),
    );
    expect(decideOutcome({ ...tenantOk, orgs: [], tenantStatus: "suspended" })).toEqual(
      refused("no_organization"),
    );
  });

  it("decideSoFar waits for facts a later row needs, and throws nothing", () => {
    expect(
      decideSoFar({
        loginValid: true,
        keycloakError: false,
        exchanged: true,
        tokenValid: true,
        fresh: true,
      }),
    ).toBeNull();
    expect(
      decideSoFar({
        loginValid: true,
        keycloakError: false,
        exchanged: true,
        tokenValid: true,
        fresh: false,
      }),
    ).toEqual(refused("stale_authentication"));
  });

  it("refuses to plan a second step-up in one sign-in", () => {
    expect(() =>
      decideOutcome({
        ...tenantOk,
        grants: [{ role: "tenant_admin", siteId: null }],
        steppedUp: true,
      }),
    ).toThrow("second step-up");
  });
});
