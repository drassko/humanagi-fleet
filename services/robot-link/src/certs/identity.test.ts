import { describe, expect, it } from "vitest";
import {
  leafDer,
  negativeFiles,
  robotFiles,
  ROBOT_IDS,
  TENANT_ID,
  fingerprintOf,
} from "../../test/helpers.js";
import { BadIdentity, peerIdentity } from "./identity.js";

describe("peerIdentity", () => {
  it("reads the tenant, robot, fingerprint and expiry of a robot certificate", () => {
    const files = robotFiles(ROBOT_IDS[0]);
    const id = peerIdentity(leafDer(files.cert));
    expect(id.tenantId).toBe(TENANT_ID);
    expect(id.robotId).toBe(ROBOT_IDS[0]);
    expect(id.fingerprint).toBe(fingerprintOf(files.cert).toString("hex"));
    expect(id.notAfter.getTime()).toBeGreaterThan(Date.now());
  });

  it("gives a superseded certificate a different fingerprint for the same robot", () => {
    const current = peerIdentity(leafDer(robotFiles(ROBOT_IDS[0]).cert));
    const old = peerIdentity(leafDer(robotFiles("superseded").cert));
    expect(old.robotId).toBe(current.robotId);
    expect(old.fingerprint).not.toBe(current.fingerprint);
  });

  it.each(["no-uri-san", "two-uri-sans", "both-usages", "server-only"])("refuses %s", (name) => {
    expect(() => peerIdentity(leafDer(negativeFiles(name).cert))).toThrow(BadIdentity);
  });

  it("refuses a missing certificate", () => {
    expect(() => peerIdentity(undefined)).toThrow(BadIdentity);
  });
});
