import { describe, expect, it } from "vitest";
import type { RealmConfig } from "../../config.js";
import {
  applyUserProfile,
  consoleClient,
  LOA_MAX_AGE,
  CODE_SET_AT,
  PROVISIONED_FOR,
  provisionerClient,
  realmSettings,
  testClient,
} from "./spec.js";

const CFG: RealmConfig = {
  keycloakUrl: "https://keycloak:8443/auth",
  bootstrapUser: "admin",
  bootstrapPassword: "x",
  realmAdminSecret: "ra",
  consoleClientSecret: "cs",
  provisionerSecret: "ps",
  publicOrigin: "https://localhost:8443",
  testClient: false,
  sessionIdleS: 900,
  sessionMaxS: 7200,
  mfaMaxAgeS: 7200,
};

describe("realm spec (F-04, Technical Plan §7)", () => {
  it("pushes the API's session lifetimes into Keycloak and binds the v1 flow", () => {
    expect(realmSettings(CFG)).toMatchObject({
      ssoSessionIdleTimeout: 900,
      ssoSessionMaxLifespan: 7200,
      browserFlow: "humanagi-browser-v1",
      otpPolicyCodeReusable: false,
      bruteForceProtected: true,
      failureFactor: 5,
      sslRequired: "all",
      organizationsEnabled: true,
    });
  });

  it("asks for the OTP on every level-2 request (maximum age 0)", () => {
    expect(LOA_MAX_AGE[2]).toBe(0);
  });

  it("forbids framing the sign-in pages", () => {
    const headers = realmSettings(CFG)["browserSecurityHeaders"] as Record<string, string>;
    expect(headers["contentSecurityPolicy"]).toContain("frame-ancestors 'none'");
    expect(headers["xFrameOptions"]).toBe("DENY");
  });

  it("makes the console a confidential PKCE client that redirects only to the callback", () => {
    const rep = consoleClient(CFG).representation;
    expect(rep).toMatchObject({
      publicClient: false,
      standardFlowEnabled: true,
      directAccessGrantsEnabled: false,
      secret: "cs",
      redirectUris: ["https://localhost:8443/v1/auth/callback"],
    });
    expect((rep["attributes"] as Record<string, string>)["pkce.code.challenge.method"]).toBe(
      "S256",
    );
  });

  it("gives the provisioning account the admin API scope and no browser flow", () => {
    const spec = provisionerClient(CFG);
    expect(spec.representation).toMatchObject({
      serviceAccountsEnabled: true,
      standardFlowEnabled: false,
    });
    expect(spec.defaultScopes).toContain("kc-admin-api");
  });

  it("makes the test client public with direct grants only", () => {
    expect(testClient().representation).toMatchObject({
      publicClient: true,
      directAccessGrantsEnabled: true,
      standardFlowEnabled: false,
    });
  });

  it("declares the provisioning attribute for admins only and requires names", () => {
    const out = applyUserProfile({
      unmanagedAttributePolicy: "ENABLED",
      attributes: [{ name: "firstName" }, { name: "lastName" }, { name: "email" }],
    });
    expect(out["unmanagedAttributePolicy"]).toBeUndefined();
    const attrs = out["attributes"] as Record<string, unknown>[];
    expect(attrs.find((a) => a["name"] === PROVISIONED_FOR)).toMatchObject({
      permissions: { view: ["admin"], edit: ["admin"] },
    });
    expect(attrs.find((a) => a["name"] === "firstName")?.["required"]).toEqual({
      roles: ["admin", "user"],
    });
    // Applying twice leaves one declaration.
    const twice = applyUserProfile(out)["attributes"] as Record<string, unknown>[];
    expect(twice.filter((a) => a["name"] === PROVISIONED_FOR)).toHaveLength(1);
  });

  it("makes email admin-editable and declares the code attribute for admins only (F-31)", () => {
    const attrs = applyUserProfile({
      attributes: [{ name: "firstName" }, { name: "lastName" }, { name: "email" }],
    })["attributes"] as Record<string, unknown>[];
    expect(attrs.find((a) => a["name"] === "email")?.["permissions"]).toEqual({
      view: ["admin", "user"],
      edit: ["admin"],
    });
    expect(attrs.find((a) => a["name"] === CODE_SET_AT)).toMatchObject({
      permissions: { view: ["admin"], edit: ["admin"] },
    });
  });
});
