/**
 * The realm objects the platform owns, built from configuration (F-04,
 * Technical Plan §7). The script names everything it writes; anything else in
 * the realm is left alone. Values here are the design's; the lifetimes and
 * secrets come from `.env` through `loadRealmConfig`.
 */
import type { RealmConfig } from "../../config.js";

export const REALM = "humanagi";
export const FLOW_ALIAS = "humanagi-browser-v1";
export const CONSOLE_CLIENT = "humanagi-console";
export const PROVISIONER_CLIENT = "humanagi-provisioner";
export const TEST_CLIENT = "humanagi-test";
export const REALM_ADMIN_CLIENT = "humanagi-realm-admin";
/** The attribute provisioning sets on users it creates (§8). */
export const PROVISIONED_FOR = "humanagi.provisioned_for";
/**
 * The creation time (ms) of the temporary password the invitee module set
 * (F-31 Terms, "Used"): an account is unused only while its password still
 * has this creation time and UPDATE_PASSWORD is pending.
 */
export const CODE_SET_AT = "humanagi.code_set_at";
/** Keycloak's own client for the account console, disabled (§7). */
export const ACCOUNT_CONSOLE_CLIENT = "account-console";

/** Level-of-authentication maximum ages, in seconds (§1, §3). Level 2 is 0: every request for it asks for the OTP. */
export const LOA_MAX_AGE = { 1: 36000, 2: 0 } as const;

const DAY_S = 86_400;
/** Keycloak's user and admin events are kept 400 days (rule 16: at least 12 months). */
export const EVENTS_EXPIRATION_S = 400 * DAY_S;

/**
 * The sign-in pages' CSP (§11). The phase-1 spike found that keycloak.v2's
 * pages and the form-post response need inline scripts, so `script-src` allows
 * 'unsafe-inline' on Keycloak's pages only (recorded in the build notes);
 * phase 6 re-checks it with the theme.
 */
export const LOGIN_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

/** The realm fields the script owns, merged into the realm representation on every run. */
export function realmSettings(cfg: RealmConfig): Record<string, unknown> {
  return {
    enabled: true,
    organizationsEnabled: true,
    sslRequired: "all",
    loginTheme: "humanagi",
    browserFlow: FLOW_ALIAS,
    // Brute-force protection (§7): 5 failures; waits grow from 60 s to 900 s;
    // failures less than 1 s apart lock for 60 s; never permanent.
    bruteForceProtected: true,
    permanentLockout: false,
    failureFactor: 5,
    waitIncrementSeconds: 60,
    maxFailureWaitSeconds: 900,
    quickLoginCheckMilliSeconds: 1000,
    minimumQuickLoginWaitSeconds: 60,
    maxDeltaTimeSeconds: 43200,
    passwordPolicy: "length(14) and notUsername and notEmail and passwordHistory(3)",
    // Session lengths follow the API's (§1); clients inherit them (0).
    ssoSessionIdleTimeout: cfg.sessionIdleS,
    ssoSessionMaxLifespan: cfg.sessionMaxS,
    clientSessionIdleTimeout: 0,
    clientSessionMaxLifespan: 0,
    // OTP (§3): TOTP, 6 digits, 30 s, an OTP cannot be reused in its window.
    otpPolicyType: "totp",
    otpPolicyAlgorithm: "HmacSHA1",
    otpPolicyDigits: 6,
    otpPolicyPeriod: 30,
    otpPolicyLookAheadWindow: 1,
    otpPolicyCodeReusable: false,
    browserSecurityHeaders: {
      contentSecurityPolicy: LOGIN_CSP,
      contentSecurityPolicyReportOnly: "",
      xContentTypeOptions: "nosniff",
      xRobotsTag: "none",
      xFrameOptions: "DENY",
      referrerPolicy: "no-referrer",
      // HSTS comes with installed certificates (F-29), as for the console.
      strictTransportSecurity: "",
    },
  };
}

/** Realm attributes the script owns, merged into the existing ones. */
export function realmAttributes(): Record<string, string> {
  return {
    "acr.loa.map": JSON.stringify({ pwd: 1, mfa: 2 }),
    adminEventsExpiration: String(EVENTS_EXPIRATION_S),
  };
}

export function eventsConfig(): Record<string, unknown> {
  return {
    eventsEnabled: true,
    eventsExpiration: EVENTS_EXPIRATION_S,
    eventsListeners: ["jboss-logging"],
    adminEventsEnabled: true,
    adminEventsDetailsEnabled: false,
  };
}

export interface ClientSpec {
  representation: Record<string, unknown>;
  defaultScopes: string[];
  optionalScopes: string[];
}

export function consoleClient(cfg: RealmConfig): ClientSpec {
  return {
    representation: {
      clientId: CONSOLE_CLIENT,
      name: "HumanAGI Fleet console",
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      clientAuthenticatorType: "client-secret",
      secret: cfg.consoleClientSecret,
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      frontchannelLogout: false,
      redirectUris: [`${cfg.publicOrigin}/v1/auth/callback`],
      webOrigins: [],
      attributes: {
        "pkce.code.challenge.method": "S256",
        "post.logout.redirect.uris": `${cfg.publicOrigin}/signed-out`,
      },
    },
    defaultScopes: ["basic", "acr", "profile", "email"],
    optionalScopes: ["organization"],
  };
}

export function provisionerClient(cfg: RealmConfig): ClientSpec {
  return {
    representation: {
      clientId: PROVISIONER_CLIENT,
      name: "HumanAGI Fleet provisioning",
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      clientAuthenticatorType: "client-secret",
      secret: cfg.provisionerSecret,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true,
      redirectUris: [],
      webOrigins: [],
    },
    defaultScopes: ["basic", "kc-admin-api"],
    optionalScopes: [],
  };
}

/** Only when KEYCLOAK_TEST_CLIENT=1 (dev and CI): direct grants for the API tests (§14). */
export function testClient(): ClientSpec {
  return {
    representation: {
      clientId: TEST_CLIENT,
      name: "HumanAGI Fleet tests (dev and CI only)",
      enabled: true,
      protocol: "openid-connect",
      publicClient: true,
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: true,
      serviceAccountsEnabled: false,
      redirectUris: [],
      webOrigins: [],
    },
    defaultScopes: ["basic", "acr", "profile", "email"],
    optionalScopes: ["organization"],
  };
}

/** The provisioning account's roles (§7, ADR-0034): no manage-realm. */
export const PROVISIONER_ROLES = ["manage-users", "manage-organizations"] as const;

/** Account-client roles removed from the realm's default roles (§7). */
export const REMOVED_DEFAULT_ROLES = ["manage-account", "view-profile"] as const;

/**
 * The user profile (§7): Keycloak 26 drops attributes it does not declare.
 * `humanagi.provisioned_for` and `humanagi.code_set_at` are visible to and
 * editable by admins only, and `email` is editable by admins only (F-31); other
 * unmanaged attributes are disabled; first and last name are required, so the
 * provisioning commands, which supply them, never trigger the update-profile page.
 */
export function applyUserProfile(profile: Record<string, unknown>): Record<string, unknown> {
  const attributes = (profile["attributes"] as Record<string, unknown>[] | undefined) ?? [];
  const named = (name: string) => attributes.find((a) => a["name"] === name);
  for (const name of ["firstName", "lastName"]) {
    const a = named(name);
    if (a) a["required"] = { roles: ["admin", "user"] };
  }
  // F-31 decision 19: people never change their own email, so an account cannot
  // move into another tenant's email domain.
  const email = named("email");
  if (email) email["permissions"] = { view: ["admin", "user"], edit: ["admin"] };
  for (const [name, displayName] of [
    [PROVISIONED_FOR, "Provisioned for"],
    [CODE_SET_AT, "Code set at"],
  ] as const) {
    const attribute = {
      name,
      displayName,
      permissions: { view: ["admin"], edit: ["admin"] },
      multivalued: false,
    };
    const existing = attributes.findIndex((a) => a["name"] === name);
    if (existing === -1) attributes.push(attribute);
    else attributes[existing] = attribute;
  }
  const out: Record<string, unknown> = { ...profile, attributes };
  delete out["unmanagedAttributePolicy"];
  return out;
}
