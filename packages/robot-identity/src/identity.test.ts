// Moved from packages/robot-sim (F-06) with the parser (F-07, ADR-0043); the
// negative certificates now come from an in-memory test CA.
import { beforeAll, describe, expect, it } from "vitest";
import { IdentityError, robotIdentity, robotUri } from "./identity.js";
import { makeTestCa, type TestCa } from "./testing/ca.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ROBOT = "00000000-0000-4000-8000-0000000000b1";

let ca: TestCa;

beforeAll(async () => {
  ca = await makeTestCa();
});

describe("robotIdentity", () => {
  it("reads tenant and robot from a robot certificate's URI SAN", async () => {
    const { certPem } = await ca.certificate({
      uris: [robotUri(TENANT, ROBOT)],
      usage: "clientAuth",
    });
    expect(robotIdentity(certPem)).toEqual({ tenantId: TENANT, robotId: ROBOT });
  });

  it("rejects a certificate with no URI SAN", async () => {
    const { certPem } = await ca.certificate({ usage: "clientAuth" });
    expect(() => robotIdentity(certPem)).toThrow(IdentityError);
  });

  it("rejects a certificate with two URI SANs", async () => {
    const { certPem } = await ca.certificate({
      uris: [robotUri(TENANT, ROBOT), robotUri(TENANT, "00000000-0000-4000-8000-0000000000b2")],
      usage: "clientAuth",
    });
    expect(() => robotIdentity(certPem)).toThrow(/2 URI SANs/);
  });

  it("rejects a server certificate (DNS SANs, no robot URN)", async () => {
    const { certPem } = await ca.certificate({ dns: ["robot-link"], usage: "serverAuth" });
    expect(() => robotIdentity(certPem)).toThrow(IdentityError);
  });

  it("rejects a URI SAN that is not a robot URN", async () => {
    const { certPem } = await ca.certificate({
      uris: ["https://example.test/"],
      usage: "clientAuth",
    });
    expect(() => robotIdentity(certPem)).toThrow(IdentityError);
  });
});

describe("robotUri", () => {
  it("builds the URN, and refuses IDs that are not lowercase UUIDs", () => {
    expect(robotUri(TENANT, ROBOT)).toBe(`urn:humanagi:tenant:${TENANT}:robot:${ROBOT}`);
    expect(() => robotUri(TENANT.toUpperCase(), ROBOT)).toThrow(IdentityError);
  });
});
