/**
 * The realm script (F-04, Technical Plan §7): `realm-provision` runs it on
 * every `pnpm dev`, and later on every `humanagi install` and `upgrade`.
 *
 * Exit codes: 0 applied; 2 could not run; 3 an old seed realm was found and
 * nothing was written (`pnpm dev` then says to reset the dev volumes).
 *
 * The credential sequence (each step idempotent, so a rerun after a crash
 * resumes): try the `humanagi-realm-admin` client; if it cannot sign in, sign
 * in as Keycloak's bootstrap admin; create or update the client with its
 * secret; grant `create-realm`; create the realm if absent; grant the
 * `humanagi-realm` client roles; sign in again with the client and verify;
 * delete the bootstrap admin user if it exists.
 */
import { loadRealmConfig, type RealmConfig } from "../../config.js";
import {
  clientCredentialsToken,
  createdId,
  KeycloakAdmin,
  KeycloakError,
  passwordToken,
} from "../admin-client.js";
import { applyRealm, type ApplyLog } from "./apply.js";
import { REALM, REALM_ADMIN_CLIENT } from "./spec.js";

export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_OLD_SEED = 3;

/** The organizations of the retired dev seed (`realm-dev.json`, MANAGED members). */
const OLD_SEED_ORGS = ["tenant-a", "tenant-b"];

const enc = encodeURIComponent;

async function canSignIn(admin: KeycloakAdmin): Promise<boolean> {
  try {
    await admin.get("/master");
    return true;
  } catch (err) {
    if (err instanceof KeycloakError && (err.status === 400 || err.status === 401)) return false;
    throw err;
  }
}

async function realmExists(admin: KeycloakAdmin): Promise<boolean> {
  const res = await admin.get(`/${REALM}`, [200, 404]);
  return res.status === 200;
}

/** True when the realm still holds the old seed's MANAGED members, which the Admin API cannot convert. */
export async function hasOldSeed(admin: KeycloakAdmin): Promise<boolean> {
  if (!(await realmExists(admin))) return false;
  for (const alias of OLD_SEED_ORGS) {
    const orgs = (
      await admin.get<{ id: string; alias: string }[]>(
        `/${REALM}/organizations?search=${enc(alias)}&exact=true`,
        [200, 400],
      )
    ).body;
    for (const org of orgs ?? []) {
      if (org.alias !== alias) continue;
      const managed = (
        await admin.get<unknown[]>(
          `/${REALM}/organizations/${org.id}/members?membershipType=MANAGED`,
        )
      ).body;
      if (managed.length > 0) return true;
    }
  }
  return false;
}

async function clientUuid(
  admin: KeycloakAdmin,
  realm: string,
  clientId: string,
): Promise<string | null> {
  const found = (await admin.get<{ id: string }[]>(`/${realm}/clients?clientId=${enc(clientId)}`))
    .body;
  return found[0]?.id ?? null;
}

/** Creates or updates `humanagi-realm-admin` in master and grants `create-realm`. */
async function ensureRealmAdminClient(
  admin: KeycloakAdmin,
  cfg: RealmConfig,
  log: ApplyLog,
): Promise<string> {
  const rep = {
    clientId: REALM_ADMIN_CLIENT,
    name: "HumanAGI Fleet realm script",
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    clientAuthenticatorType: "client-secret",
    secret: cfg.realmAdminSecret,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
  };
  let id = await clientUuid(admin, "master", REALM_ADMIN_CLIENT);
  if (id === null) {
    id = createdId(await admin.post("/master/clients", rep));
    log.line(`created client ${REALM_ADMIN_CLIENT} in master`);
  } else {
    const current = (await admin.get<Record<string, unknown>>(`/master/clients/${id}`)).body;
    await admin.put(`/master/clients/${id}`, { ...current, ...rep });
  }
  // Without the admin API audience, every Admin API call answers 401 (M0/M1 spike, Q3).
  const scopes = (await admin.get<{ id: string; name: string }[]>("/master/client-scopes")).body;
  const adminApi = scopes.find((s) => s.name === "kc-admin-api");
  if (!adminApi) throw new Error("Client scope kc-admin-api not found in master");
  const defaults = (
    await admin.get<{ name: string }[]>(`/master/clients/${id}/default-client-scopes`)
  ).body;
  if (!defaults.some((s) => s.name === "kc-admin-api")) {
    await admin.put(`/master/clients/${id}/default-client-scopes/${adminApi.id}`, undefined);
  }
  const user = (await admin.get<{ id: string }>(`/master/clients/${id}/service-account-user`)).body;
  const mapped = (
    await admin.get<{ name: string }[]>(`/master/users/${user.id}/role-mappings/realm`)
  ).body;
  if (!mapped.some((r) => r.name === "create-realm")) {
    const role = (await admin.get<unknown>("/master/roles/create-realm")).body;
    await admin.post(`/master/users/${user.id}/role-mappings/realm`, [role]);
  }
  return user.id;
}

/** Grants the roles of master's `humanagi-realm` client that manage the realm (all but impersonation). */
async function grantRealmRoles(admin: KeycloakAdmin, serviceUser: string): Promise<void> {
  const realmClient = await clientUuid(admin, "master", `${REALM}-realm`);
  if (realmClient === null) throw new Error(`Client ${REALM}-realm not found in master`);
  const roles = (
    await admin.get<{ name: string }[]>(`/master/clients/${realmClient}/roles`)
  ).body.filter((r) => r.name !== "impersonation");
  const mapped = (
    await admin.get<{ name: string }[]>(
      `/master/users/${serviceUser}/role-mappings/clients/${realmClient}`,
    )
  ).body;
  const missing = roles.filter((r) => !mapped.some((m) => m.name === r.name));
  if (missing.length > 0) {
    await admin.post(`/master/users/${serviceUser}/role-mappings/clients/${realmClient}`, missing);
  }
}

async function deleteBootstrapAdmin(
  admin: KeycloakAdmin,
  cfg: RealmConfig,
  log: ApplyLog,
): Promise<void> {
  const users = (
    await admin.get<{ id: string; username: string }[]>(
      `/master/users?username=${enc(cfg.bootstrapUser)}&exact=true`,
    )
  ).body;
  for (const u of users) {
    if (u.username !== cfg.bootstrapUser) continue;
    await admin.delete(`/master/users/${u.id}`);
    log.line("deleted Keycloak's bootstrap admin user");
  }
}

export interface RunDeps {
  cfg: RealmConfig;
  log: ApplyLog;
  /** Builds an admin client from a token source (tests pass their own). */
  admin(tokens: () => Promise<string>): KeycloakAdmin;
}

export async function run(deps: RunDeps): Promise<number> {
  const { cfg, log } = deps;
  const viaClient = deps.admin(
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
  let admin: KeycloakAdmin;
  let bootstrap: KeycloakAdmin | null = null;
  if (await canSignIn(viaClient)) {
    admin = viaClient;
  } else {
    bootstrap = deps.admin(
      passwordToken(
        cfg.keycloakUrl,
        "master",
        "admin-cli",
        cfg.bootstrapUser,
        cfg.bootstrapPassword,
      ),
    );
    if (!(await canSignIn(bootstrap))) {
      log.line(
        "neither the humanagi-realm-admin client nor the bootstrap admin can sign in; see services/api/README.md",
      );
      return EXIT_FAILED;
    }
    admin = bootstrap;
  }

  // Before any write.
  if (await hasOldSeed(admin)) {
    log.line(
      "found the old dev seed realm (MANAGED members), which cannot be converted; nothing was written",
    );
    return EXIT_OLD_SEED;
  }

  if (bootstrap !== null) {
    const serviceUser = await ensureRealmAdminClient(bootstrap, cfg, log);
    if (!(await realmExists(bootstrap))) {
      await bootstrap.post("/", { realm: REALM, enabled: true, organizationsEnabled: true });
      log.line(`created realm ${REALM}`);
    }
    await grantRealmRoles(bootstrap, serviceUser);
    const fresh = deps.admin(
      clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
    );
    if (!(await canSignIn(fresh)) || !(await realmExists(fresh))) {
      log.line("the humanagi-realm-admin client could not manage the realm after it was created");
      return EXIT_FAILED;
    }
    await deleteBootstrapAdmin(bootstrap, cfg, log);
    admin = fresh;
  } else if (!(await realmExists(admin))) {
    await admin.post("/", { realm: REALM, enabled: true, organizationsEnabled: true });
    log.line(`created realm ${REALM}`);
  }

  await applyRealm(admin, cfg, log);
  log.line("realm applied");
  return EXIT_OK;
}

async function main(): Promise<number> {
  try {
    const cfg = loadRealmConfig(process.env);
    return await run({
      cfg,
      log: { line: (text) => console.log(`realm-provision: ${text}`) },
      admin: (tokens) => new KeycloakAdmin(cfg.keycloakUrl, tokens),
    });
  } catch (err) {
    // The message names the failing call and status, never a secret.
    console.error(`realm-provision: ${(err as Error).message}`);
    return EXIT_FAILED;
  }
}

// process.exit: the HTTP agent keeps idle connections open.
if (process.argv[1]?.endsWith("keycloak/realm/cli.ts")) {
  main().then(
    (code) => process.exit(code),
    () => process.exit(EXIT_FAILED),
  );
}
