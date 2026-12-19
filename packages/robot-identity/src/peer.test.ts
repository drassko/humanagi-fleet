import { X509Certificate } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { robotUri } from "./identity.js";
import { BadIdentity, peerIdentity } from "./peer.js";
import { makeTestCa, type TestCa } from "./testing/index.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "0b000000-0000-4000-8000-000000000001";

let ca: TestCa;
beforeAll(async () => {
  ca = await makeTestCa();
});

/** The leaf's DER bytes, as TLS hands them to the server. */
async function leaf(opts: Parameters<TestCa["certificate"]>[0]): Promise<Buffer> {
  const { certPem } = await ca.certificate(opts);
  return new X509Certificate(certPem).raw;
}

describe("peerIdentity (moved from robot-link by F-12)", () => {
  it("reads the tenant, robot, fingerprint and expiry of a robot certificate", async () => {
    const der = await leaf({ uris: [robotUri(TENANT, ROBOT)], usage: "clientAuth" });
    const id = peerIdentity(der);
    expect(id.tenantId).toBe(TENANT);
    expect(id.robotId).toBe(ROBOT);
    expect(id.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(id.notAfter.getTime()).toBeGreaterThan(Date.now());
  });

  it("gives a second certificate for the same robot a different fingerprint", async () => {
    const a = peerIdentity(await leaf({ uris: [robotUri(TENANT, ROBOT)], usage: "clientAuth" }));
    const b = peerIdentity(await leaf({ uris: [robotUri(TENANT, ROBOT)], usage: "clientAuth" }));
    expect(b.robotId).toBe(a.robotId);
    expect(b.fingerprint).not.toBe(a.fingerprint);
  });

  it.each([
    ["no URI SAN", { usage: "clientAuth" as const }],
    [
      "two URI SANs",
      { uris: [robotUri(TENANT, ROBOT), robotUri(TENANT, TENANT)], usage: "clientAuth" as const },
    ],
    ["both usages", { uris: [robotUri(TENANT, ROBOT)], usage: "both" as const }],
    ["server-only", { uris: [robotUri(TENANT, ROBOT)], usage: "serverAuth" as const }],
  ])("refuses %s", async (_name, opts) => {
    const der = await leaf(opts);
    expect(() => peerIdentity(der)).toThrow(BadIdentity);
  });

  it("refuses a missing certificate", () => {
    expect(() => peerIdentity(undefined)).toThrow(BadIdentity);
    expect(() => peerIdentity(Buffer.alloc(0))).toThrow(BadIdentity);
  });
});
