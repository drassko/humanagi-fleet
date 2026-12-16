import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IdentityError, robotIdentity } from "./identity.js";
import { ROBOT_ID, TENANT_ID, negative, robotFiles } from "./test/helpers.js";

describe("robotIdentity", () => {
  it("reads tenant and robot from a robot certificate's URI SAN", () => {
    expect(robotIdentity(readFileSync(robotFiles().cert))).toEqual({
      tenantId: TENANT_ID,
      robotId: ROBOT_ID,
    });
  });

  it("rejects a certificate with no URI SAN", () => {
    expect(() => robotIdentity(readFileSync(negative("no-uri-san").cert))).toThrow(IdentityError);
  });

  it("rejects a certificate with two URI SANs", () => {
    expect(() => robotIdentity(readFileSync(negative("two-uri-sans").cert))).toThrow(/2 URI SANs/);
  });

  it("rejects a server certificate (DNS SANs, no robot URN)", () => {
    expect(() =>
      robotIdentity(
        readFileSync(`${robotFiles().ca.replace("ca.pem", "")}servers/robot-link/cert.pem`),
      ),
    ).toThrow(IdentityError);
  });
});
