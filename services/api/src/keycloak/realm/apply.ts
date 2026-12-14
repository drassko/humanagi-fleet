/**
 * Applies the owned realm objects (F-04, Technical Plan §7). On every run it
 * writes the full representation of every owned object (merged over what
 * Keycloak returns, so server-filled fields stay), so a manual change to an
 * owned object is overwritten and two runs leave the same state. It names
 * everything it touches; no comparison, no drift mode, no state tracking.
 * The flow is created once (version v1); a later change is a new version.
 */
import type { RealmConfig } from "../../config.js";
import { createdId, type KeycloakAdmin } from "../admin-client.js";
import {
  ACCOUNT_CONSOLE_CLIENT,
  applyUserProfile,
  consoleClient,
  eventsConfig,
  FLOW_ALIAS,
  LOA_MAX_AGE,
  provisionerClient,
  PROVISIONER_ROLES,
  REALM,
  realmAttributes,
  realmSettings,
  REMOVED_DEFAULT_ROLES,
  TEST_CLIENT,
  testClient,
  type ClientSpec,
} from "./spec.js";

export interface ApplyLog {
  /** One line per object created or removed (§7). */
  line(text: string): void;
}

const R = `/${REALM}`;
const enc = encodeURIComponent;

interface Execution {
  id: string;
  level: number;
  index: number;
  displayName?: string;
  providerId?: string;
  requirement: string;
  authenticationConfig?: string;
  flowId?: string;
}

async function executions(admin: KeycloakAdmin, alias: string): Promise<Execution[]> {
  return (await admin.get<Execution[]>(`${R}/authentication/flows/${enc(alias)}/executions`)).body;
}

/** Creates `humanagi-browser-v1` from Keycloak's browser flow, if it does not exist (§3, §7). */
export async function ensureFlow(admin: KeycloakAdmin, log: ApplyLog): Promise<void> {
  const flows = (await admin.get<{ alias: string }[]>(`${R}/authentication/flows`)).body;
  if (flows.some((f) => f.alias === FLOW_ALIAS)) return;

  await admin.post(`${R}/authentication/flows/browser/copy`, { newName: FLOW_ALIAS });
  const forms = `${FLOW_ALIAS} forms`;
  for (const x of await executions(admin, FLOW_ALIAS)) {
    const name = x.displayName ?? "";
    if (
      x.level === 1 &&
      (name === "Username Password Form" || /Conditional (2FA|OTP)$/.test(name))
    ) {
      await admin.delete(`${R}/authentication/executions/${x.id}`);
    }
  }
  const steps = [
    { level: 1, authenticator: "auth-username-password-form", reference: "pwd" },
    { level: 2, authenticator: "auth-otp-form", reference: "otp" },
  ] as const;
  for (const step of steps) {
    const sub = `${FLOW_ALIAS}-loa-${step.level}`;
    await admin.post(`${R}/authentication/flows/${enc(forms)}/executions/flow`, {
      alias: sub,
      type: "basic-flow",
      description: `Level of authentication ${step.level}`,
      provider: "registration-page-form",
    });
    await admin.post(`${R}/authentication/flows/${enc(sub)}/executions/execution`, {
      provider: "conditional-level-of-authentication",
    });
    await admin.post(`${R}/authentication/flows/${enc(sub)}/executions/execution`, {
      provider: step.authenticator,
    });
    for (const x of await executions(admin, sub)) {
      await admin.put(`${R}/authentication/flows/${enc(sub)}/executions`, {
        ...x,
        requirement: "REQUIRED",
      });
      const config =
        x.providerId === "conditional-level-of-authentication"
          ? {
              alias: `${sub}-condition`,
              config: {
                "loa-condition-level": String(step.level),
                "loa-max-age": String(LOA_MAX_AGE[step.level]),
              },
            }
          : { alias: `${sub}-amr`, config: { "default.reference.value": step.reference } };
      await admin.post(`${R}/authentication/executions/${x.id}/config`, config);
    }
    const parent = (await executions(admin, forms)).find((x) => x.displayName === sub);
    if (!parent) throw new Error(`Subflow ${sub} not found after creating it`);
    await admin.put(`${R}/authentication/flows/${enc(forms)}/executions`, {
      ...parent,
      requirement: "CONDITIONAL",
    });
  }
  log.line(`created authentication flow ${FLOW_ALIAS}`);
}

/** The realm's owned settings, attributes and event settings (§7). */
export async function applyRealmSettings(admin: KeycloakAdmin, cfg: RealmConfig): Promise<void> {
  const realm = (await admin.get<Record<string, unknown>>(R)).body;
  const attributes = {
    ...((realm["attributes"] as Record<string, string> | undefined) ?? {}),
    ...realmAttributes(),
  };
  await admin.put(R, { ...realm, ...realmSettings(cfg), attributes });
  await admin.put(`${R}/events/config`, eventsConfig());
}

export async function applyUserProfileConfig(admin: KeycloakAdmin): Promise<void> {
  const profile = (await admin.get<Record<string, unknown>>(`${R}/users/profile`)).body;
  await admin.put(`${R}/users/profile`, applyUserProfile(profile));
}

async function clientUuid(admin: KeycloakAdmin, clientId: string): Promise<string | null> {
  const found = (await admin.get<{ id: string }[]>(`${R}/clients?clientId=${enc(clientId)}`)).body;
  return found[0]?.id ?? null;
}

async function scopeIds(admin: KeycloakAdmin): Promise<Map<string, string>> {
  const scopes = (await admin.get<{ id: string; name: string }[]>(`${R}/client-scopes`)).body;
  return new Map(scopes.map((s) => [s.name, s.id]));
}

/** Makes a client's default and optional scopes exactly the named ones. */
async function applyScopes(
  admin: KeycloakAdmin,
  id: string,
  spec: ClientSpec,
  ids: Map<string, string>,
): Promise<void> {
  for (const [kind, wanted] of [
    ["default-client-scopes", spec.defaultScopes],
    ["optional-client-scopes", spec.optionalScopes],
  ] as const) {
    const current = (await admin.get<{ id: string; name: string }[]>(`${R}/clients/${id}/${kind}`))
      .body;
    for (const s of current) {
      if (!wanted.includes(s.name)) await admin.delete(`${R}/clients/${id}/${kind}/${s.id}`);
    }
    for (const name of wanted) {
      const scopeId = ids.get(name);
      if (!scopeId) throw new Error(`Client scope ${name} does not exist in realm ${REALM}`);
      if (!current.some((s) => s.name === name)) {
        await admin.put(`${R}/clients/${id}/${kind}/${scopeId}`, undefined);
      }
    }
  }
}

/** Creates or overwrites a client and its scopes; returns its internal ID. */
async function applyClient(
  admin: KeycloakAdmin,
  spec: ClientSpec,
  ids: Map<string, string>,
  log: ApplyLog,
): Promise<string> {
  const clientId = spec.representation["clientId"] as string;
  let id = await clientUuid(admin, clientId);
  if (id === null) {
    id = createdId(await admin.post(`${R}/clients`, spec.representation));
    log.line(`created client ${clientId}`);
  } else {
    const current = (await admin.get<Record<string, unknown>>(`${R}/clients/${id}`)).body;
    const attributes = {
      ...((current["attributes"] as Record<string, string> | undefined) ?? {}),
      ...((spec.representation["attributes"] as Record<string, string> | undefined) ?? {}),
    };
    await admin.put(`${R}/clients/${id}`, { ...current, ...spec.representation, attributes });
  }
  await applyScopes(admin, id, spec, ids);
  return id;
}

async function removeClient(admin: KeycloakAdmin, clientId: string, log: ApplyLog): Promise<void> {
  const id = await clientUuid(admin, clientId);
  if (id === null) return;
  await admin.delete(`${R}/clients/${id}`);
  log.line(`removed client ${clientId}`);
}

/** The provisioning account gets manage-users and manage-organizations, and nothing more (§7). */
async function applyProvisionerRoles(admin: KeycloakAdmin, id: string): Promise<void> {
  const rm = await clientUuid(admin, "realm-management");
  if (rm === null) throw new Error("realm-management client not found");
  const user = (await admin.get<{ id: string }>(`${R}/clients/${id}/service-account-user`)).body;
  const mapped = (
    await admin.get<{ name: string }[]>(`${R}/users/${user.id}/role-mappings/clients/${rm}`)
  ).body;
  const extra = mapped.filter((r) => !(PROVISIONER_ROLES as readonly string[]).includes(r.name));
  if (extra.length > 0) {
    await admin.delete(`${R}/users/${user.id}/role-mappings/clients/${rm}`, extra);
  }
  const missing = [];
  for (const name of PROVISIONER_ROLES) {
    if (!mapped.some((r) => r.name === name)) {
      missing.push((await admin.get<unknown>(`${R}/clients/${rm}/roles/${name}`)).body);
    }
  }
  if (missing.length > 0) {
    await admin.post(`${R}/users/${user.id}/role-mappings/clients/${rm}`, missing);
  }
}

/** Removes manage-account and view-profile from the realm's default roles (§7). */
async function applyDefaultRoles(admin: KeycloakAdmin): Promise<void> {
  const realm = (await admin.get<{ defaultRole?: { id: string } }>(R)).body;
  const roleId = realm.defaultRole?.id;
  if (!roleId) return;
  const composites = (
    await admin.get<{ name: string; clientRole: boolean }[]>(
      `${R}/roles-by-id/${roleId}/composites`,
    )
  ).body;
  const remove = composites.filter(
    (c) => c.clientRole && (REMOVED_DEFAULT_ROLES as readonly string[]).includes(c.name),
  );
  if (remove.length > 0) await admin.delete(`${R}/roles-by-id/${roleId}/composites`, remove);
}

async function disableAccountConsole(admin: KeycloakAdmin): Promise<void> {
  const id = await clientUuid(admin, ACCOUNT_CONSOLE_CLIENT);
  if (id === null) return;
  const current = (await admin.get<Record<string, unknown>>(`${R}/clients/${id}`)).body;
  await admin.put(`${R}/clients/${id}`, { ...current, enabled: false });
}

interface Mapper {
  id?: string;
  name: string;
  protocol: string;
  protocolMapper: string;
  config: Record<string, string>;
}

/** The organization claim carries the organization ID; `amr` is emitted (§2, §3). */
async function applyMappers(admin: KeycloakAdmin, ids: Map<string, string>): Promise<void> {
  const org = ids.get("organization");
  if (!org) throw new Error("Client scope organization does not exist (organizations enabled?)");
  const orgMappers = (
    await admin.get<Mapper[]>(`${R}/client-scopes/${org}/protocol-mappers/models`)
  ).body;
  for (const m of orgMappers.filter(
    (x) => x.protocolMapper === "oidc-organization-membership-mapper",
  )) {
    await admin.put(`${R}/client-scopes/${org}/protocol-mappers/models/${m.id ?? ""}`, {
      ...m,
      config: { ...m.config, addOrganizationId: "true", "id.token.claim": "true" },
    });
  }
  const acr = ids.get("acr");
  if (!acr) throw new Error("Client scope acr does not exist");
  const amr: Mapper = {
    name: "humanagi-amr",
    protocol: "openid-connect",
    protocolMapper: "oidc-amr-mapper",
    config: {
      "id.token.claim": "true",
      "access.token.claim": "true",
      "introspection.token.claim": "true",
    },
  };
  const acrMappers = (
    await admin.get<Mapper[]>(`${R}/client-scopes/${acr}/protocol-mappers/models`)
  ).body;
  const existing = acrMappers.find((m) => m.name === amr.name);
  if (existing?.id) {
    await admin.put(`${R}/client-scopes/${acr}/protocol-mappers/models/${existing.id}`, {
      ...existing,
      ...amr,
    });
  } else {
    await admin.post(`${R}/client-scopes/${acr}/protocol-mappers/models`, amr);
  }
}

/** Everything the realm script owns, in dependency order. The realm must exist. */
export async function applyRealm(
  admin: KeycloakAdmin,
  cfg: RealmConfig,
  log: ApplyLog,
): Promise<void> {
  // Organizations must be on before the organization scope exists.
  const realm = (await admin.get<Record<string, unknown>>(R)).body;
  if (realm["organizationsEnabled"] !== true) {
    await admin.put(R, { ...realm, organizationsEnabled: true });
  }
  await ensureFlow(admin, log);
  await applyRealmSettings(admin, cfg);
  await applyUserProfileConfig(admin);
  await applyDefaultRoles(admin);
  const ids = await scopeIds(admin);
  await applyMappers(admin, ids);
  await applyClient(admin, consoleClient(cfg), ids, log);
  const provisioner = await applyClient(admin, provisionerClient(cfg), ids, log);
  await applyProvisionerRoles(admin, provisioner);
  if (cfg.testClient) await applyClient(admin, testClient(), ids, log);
  else await removeClient(admin, TEST_CLIENT, log);
  await disableAccountConsole(admin);
}
