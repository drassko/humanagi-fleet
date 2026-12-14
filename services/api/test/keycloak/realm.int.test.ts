// The realm script against the dev stack's Keycloak (F-04, Technical Plan §7;
// plan item 9). Runs in api-test after `pnpm dev` has provisioned the realm.
// Synthetic users only.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadRealmConfig, type RealmConfig } from "../../src/config.js";
import {
  clientCredentialsToken,
  createdId,
  KeycloakAdmin,
  KeycloakError,
} from "../../src/keycloak/admin-client.js";
import { applyRealm } from "../../src/keycloak/realm/apply.js";
import {
  CONSOLE_CLIENT,
  PROVISIONER_CLIENT,
  REALM,
  REALM_ADMIN_CLIENT,
  TEST_CLIENT,
} from "../../src/keycloak/realm/spec.js";

const R = `/${REALM}`;
let cfg: RealmConfig;
let admin: KeycloakAdmin;
const quiet = { line: () => undefined };

async function client(clientId: string): Promise<Record<string, unknown> | null> {
  const found = (
    await admin.get<Record<string, unknown>[]>(
      `${R}/clients?clientId=${encodeURIComponent(clientId)}`,
    )
  ).body;
  return found[0] ?? null;
}

/** The owned state, without fields Keycloak changes by itself. */
async function snapshot() {
  const realm = (await admin.get<Record<string, unknown>>(R)).body;
  const pick = (o: Record<string, unknown> | null, keys: string[]) =>
    Object.fromEntries(keys.map((k) => [k, o?.[k]]));
  return {
    realm: pick(realm, [
      "browserFlow",
      "ssoSessionIdleTimeout",
      "ssoSessionMaxLifespan",
      "passwordPolicy",
      "bruteForceProtected",
      "otpPolicyCodeReusable",
      "loginTheme",
      "browserSecurityHeaders",
    ]),
    console: pick(await client(CONSOLE_CLIENT), ["redirectUris", "publicClient", "attributes"]),
    provisioner: pick(await client(PROVISIONER_CLIENT), ["serviceAccountsEnabled"]),
    test: (await client(TEST_CLIENT)) !== null,
  };
}

beforeAll(() => {
  cfg = { ...loadRealmConfig(process.env), testClient: true };
  admin = new KeycloakAdmin(
    cfg.keycloakUrl,
    clientCredentialsToken(cfg.keycloakUrl, "master", REALM_ADMIN_CLIENT, cfg.realmAdminSecret),
  );
});

afterAll(async () => {
  // Leave the realm as `pnpm dev` made it, with the test client present.
  await applyRealm(admin, { ...cfg, testClient: true }, quiet);
});

describe("the realm script", () => {
  it("leaves the same state after two runs", async () => {
    await applyRealm(admin, cfg, quiet);
    const first = await snapshot();
    await applyRealm(admin, cfg, quiet);
    expect(await snapshot()).toEqual(first);
    expect(first.realm["browserFlow"]).toBe("humanagi-browser-v1");
    expect(first.test).toBe(true);
  });

  it("overwrites a manual change to an owned object", async () => {
    const c = await client(CONSOLE_CLIENT);
    await admin.put(`${R}/clients/${String(c?.["id"])}`, {
      ...c,
      redirectUris: ["https://evil.example/cb"],
    });
    await applyRealm(admin, cfg, quiet);
    expect((await client(CONSOLE_CLIENT))?.["redirectUris"]).toEqual([
      `${cfg.publicOrigin}/v1/auth/callback`,
    ]);
  });

  it("removes humanagi-test when the flag is off", async () => {
    await applyRealm(admin, { ...cfg, testClient: false }, quiet);
    expect(await client(TEST_CLIENT)).toBeNull();
    await applyRealm(admin, cfg, quiet);
    expect(await client(TEST_CLIENT)).not.toBeNull();
  });
});

describe("the provisioning account (ADR-0034)", () => {
  it("cannot assign realm-admin to anyone, and no realm role names a super admin", async () => {
    const provisioner = new KeycloakAdmin(
      cfg.keycloakUrl,
      clientCredentialsToken(cfg.keycloakUrl, REALM, PROVISIONER_CLIENT, cfg.provisionerSecret),
    );
    const userId = createdId(
      await provisioner.post(`${R}/users`, {
        username: `synthetic-${randomUUID()}@example.test`,
        email: `synthetic-${randomUUID()}@example.test`,
        firstName: "Synthetic",
        lastName: "Person",
        enabled: true,
      }),
    );
    try {
      const rm = (await admin.get<{ id: string }[]>(`${R}/clients?clientId=realm-management`))
        .body[0]?.id;
      const role = (await admin.get<unknown>(`${R}/clients/${String(rm)}/roles/realm-admin`)).body;
      let status = 0;
      try {
        await provisioner.post(`${R}/users/${userId}/role-mappings/clients/${String(rm)}`, [role]);
      } catch (err) {
        status = err instanceof KeycloakError ? err.status : -1;
      }
      expect(status).toBe(403);
      const roles = (await admin.get<{ name: string }[]>(`${R}/roles`)).body.map((r) => r.name);
      expect(roles.filter((n) => /super|platform/i.test(n))).toEqual([]);
    } finally {
      await admin.delete(`${R}/users/${userId}`);
    }
  });
});
