// Synthetic test data (CLAUDE.md §5.2): people and organizations under example.test; not real data.
/**
 * Test sessions from real Keycloak tokens (F-04, Technical Plan §14; plan item
 * 27). Users are created through the Admin API with the realm-admin secret,
 * without required actions; tokens come from `humanagi-test` (direct grants,
 * dev and CI only) and go through the same `sessionFromTokens` the callback
 * uses. The second factor is set by a direct UPDATE as the superuser: the
 * password grant cannot run the OTP step, and no function for it ships.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { loadAuth, loadRealmConfig } from "../../src/config.js";
import type { Db } from "../../src/db/index.js";
import {
  clientCredentialsToken,
  createdId,
  defaultFetch,
  KeycloakAdmin,
} from "../../src/keycloak/admin-client.js";
import { REALM, REALM_ADMIN_CLIENT, TEST_CLIENT } from "../../src/keycloak/realm/spec.js";
import { createOidc, type Oidc } from "../../src/auth/oidc.js";
import { createSession, sessionFromTokens, type FromTokens } from "../../src/auth/session.js";

export const realmCfg = loadRealmConfig(process.env);
export const authCfg = loadAuth(process.env);
const R = `/${REALM}`;

/** The synthetic email domain; `cleanupKeycloak` removes every user under it. */
export const TEST_DOMAIN = "sessions.example.test";
/** Organizations this helper creates start with this; `cleanupKeycloak` removes them. */
export const ORG_PREFIX = "stest-";

export const unique = (): string => randomUUID().slice(0, 8);

export function realmAdmin(): KeycloakAdmin {
  return new KeycloakAdmin(
    realmCfg.keycloakUrl,
    clientCredentialsToken(
      realmCfg.keycloakUrl,
      "master",
      REALM_ADMIN_CLIENT,
      realmCfg.realmAdminSecret,
    ),
  );
}

/** The OIDC verifier the API uses, pointed at the dev stack's Keycloak. */
export function stackOidc(): Oidc {
  return createOidc({
    publicOrigin: authCfg.publicOrigin,
    internalUrl: authCfg.oidcInternalUrl,
    clientSecret: authCfg.consoleClientSecret,
  });
}

export async function createOrg(admin: KeycloakAdmin): Promise<{ alias: string; orgId: string }> {
  const alias = `${ORG_PREFIX}${unique()}`;
  const res = await admin.post(`${R}/organizations`, {
    name: `Synthetic ${alias}`,
    alias,
    enabled: true,
    domains: [{ name: `${alias}.${TEST_DOMAIN}`, verified: false }],
  });
  return { alias, orgId: createdId(res) };
}

export interface TestUser {
  email: string;
  password: string;
  userId: string;
}

/** A Keycloak user without required actions, optionally a member of one organization. */
export async function createUser(admin: KeycloakAdmin, orgId?: string): Promise<TestUser> {
  const email = `user-${unique()}@${TEST_DOMAIN}`;
  const password = randomBytes(18).toString("base64url");
  const res = await admin.post(`${R}/users`, {
    username: email,
    email,
    emailVerified: true,
    firstName: "Synthetic",
    lastName: "Person",
    enabled: true,
    requiredActions: [],
    credentials: [{ type: "password", value: password, temporary: false }],
  });
  const userId = createdId(res);
  if (orgId !== undefined) {
    // The membership call takes the user ID as a JSON string body (M0/M1 spike, Q6).
    await admin.post(`${R}/organizations/${orgId}/members`, userId, [201, 204]);
  }
  return { email, password, userId };
}

/**
 * Completes an invitee's code step as Keycloak would after the person chose a
 * password (F-31 plan item 21): a non-temporary password, then no required
 * actions, so the password grant can sign them in. The account counts as used
 * afterwards.
 */
export async function completeCodeStep(
  admin: KeycloakAdmin,
  user: { email: string; userId: string },
): Promise<TestUser> {
  const password = randomBytes(18).toString("base64url");
  await admin.put(`${R}/users/${user.userId}/reset-password`, {
    type: "password",
    value: password,
    temporary: false,
  });
  const rep = (await admin.get<Record<string, unknown>>(`${R}/users/${user.userId}`)).body;
  await admin.put(`${R}/users/${user.userId}`, { ...rep, requiredActions: [] });
  return { email: user.email, password, userId: user.userId };
}

/** An ID token from `humanagi-test` with the password grant. */
export async function passwordIdToken(user: TestUser, scope: string): Promise<string> {
  const res = await defaultFetch(
    `${authCfg.oidcInternalUrl}/realms/${REALM}/protocol/openid-connect/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        client_id: TEST_CLIENT,
        username: user.email,
        password: user.password,
        scope,
      }).toString(),
    },
  );
  if (res.status !== 200) throw new Error(`password grant failed with status ${res.status}`);
  const idToken = (JSON.parse(await res.text()) as { id_token?: unknown }).id_token;
  if (typeof idToken !== "string") throw new Error("password grant returned no ID token");
  return idToken;
}

export type SessionsDb = Pick<
  Db,
  "tx" | "resolveTenant" | "upsertPerson" | "personCodeUsed" | "platformGrantOf" | "sessionCreate"
>;

/** The person row for a user, as the callback would create it (to seed memberships first). */
export async function personFor(
  db: Pick<Db, "upsertPerson">,
  user: TestUser,
  oidc: Oidc,
): Promise<string> {
  const claims = await oidc.verify(await passwordIdToken(user, "openid"), {
    clientId: TEST_CLIENT,
    now: new Date(),
  });
  return (await db.upsertPerson(claims.sub, claims.name, claims.email)).personId;
}

/** Signs a user in from real tokens: the outcome of `sessionFromTokens`. */
export async function signInWithTokens(
  deps: { db: SessionsDb; oidc: Oidc; now?: () => Date },
  user: TestUser,
  intent: "auto" | "tenant" | "platform",
  org: string | null = null,
): Promise<FromTokens> {
  const scope =
    intent === "platform"
      ? "openid"
      : intent === "tenant"
        ? `openid organization:${org ?? ""}`
        : "openid organization";
  const idToken = await passwordIdToken(user, scope);
  return sessionFromTokens(
    {
      db: deps.db,
      oidc: deps.oidc,
      now: deps.now ?? (() => new Date()),
      lifetimes: authCfg,
      requestId: `test-${randomUUID()}`,
    },
    { idToken },
    { clientId: TEST_CLIENT, mfaRequested: false, intent, org },
  );
}

/**
 * A session cookie for the user. A tenant admin's sign-in ends in a step-up
 * here (the password grant has no OTP), so the session is created from its
 * pending form; `withStepUp` then sets `step_up_at` as the superuser.
 */
export async function sessionCookie(
  deps: { db: SessionsDb; oidc: Oidc; superuser: pg.Client; now?: () => Date },
  user: TestUser,
  intent: "auto" | "tenant" | "platform",
  options: { org?: string; stepUpAt?: Date } = {},
): Promise<string> {
  const result = await signInWithTokens(deps, user, intent, options.org ?? null);
  if (result.kind === "refused") throw new Error(`sign-in refused: ${result.reason}`);
  const now = (deps.now ?? (() => new Date()))();
  const { cookie, idHash } =
    result.kind === "session" ? result : await createSession(deps.db, result.pending, now, authCfg);
  if (options.stepUpAt !== undefined) {
    await deps.superuser.query(
      "UPDATE app.console_sessions SET step_up_at = $2 WHERE id_hash = $1",
      [idHash, options.stepUpAt],
    );
  }
  return cookie;
}

/** Removes the users and organizations this helper created. */
export async function cleanupKeycloak(admin: KeycloakAdmin): Promise<void> {
  const users = (await admin.get<{ id: string }[]>(`${R}/users?email=${TEST_DOMAIN}&max=500`)).body;
  for (const u of users) await admin.delete(`${R}/users/${u.id}`, undefined, [204, 404]);
  const orgs = (
    await admin.get<{ id: string; alias: string }[]>(`${R}/organizations?first=0&max=1000`)
  ).body;
  for (const o of orgs.filter((x) => x.alias.startsWith(ORG_PREFIX))) {
    await admin.delete(`${R}/organizations/${o.id}`, undefined, [204, 404]);
  }
}
