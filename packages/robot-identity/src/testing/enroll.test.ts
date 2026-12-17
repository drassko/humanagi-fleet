// The test enrollment client against a local HTTPS server (F-07): a matching
// pin enrolls; a mismatched pin stops before the enrollment call.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeEnrollmentToken, spkiPin } from "../token.js";
import { makeTestCa, type TestCa } from "./ca.js";
import { EnrollError, enrollForTest } from "./enroll.js";

const HOST = "robots.test";
let ca: TestCa;
let server: Server;
let port: number;
let enrollCalls: number;

const lookup = ((_host: string, opts: unknown, cb?: unknown) => {
  const done = (typeof opts === "function" ? opts : cb) as (...a: unknown[]) => void;
  const all = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all;
  if (all) done(null, [{ address: "127.0.0.1", family: 4 }]);
  else done(null, "127.0.0.1", 4);
}) as never;

beforeAll(async () => {
  ca = await makeTestCa();
  const tls = await ca.certificate({ dns: [HOST], usage: "serverAuth" });
  enrollCalls = 0;
  server = createServer(
    { cert: tls.certPem, key: tls.keyPem, minVersion: "TLSv1.3" },
    (req, res) => {
      if (req.method === "GET" && req.url === "/v1/robot-enrollment/ca") {
        res.writeHead(200, { "content-type": "application/pem-certificate-chain" });
        res.end(ca.chainPem);
        return;
      }
      if (req.method === "POST" && req.url === "/v1/robot-enrollment") {
        enrollCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            certificate: "CERT",
            chain: ca.intermediatePem,
            robot: { id: "r", tenantId: "t", name: "Q-07" },
            notAfter: "2027-12-17T10:00:00Z",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

function token(pin: string): string {
  return encodeEnrollmentToken({
    tenantId: "7e000000-0000-4000-8000-000000000001",
    tokenId: "70000000-0000-4000-8000-0000000000a1",
    secret: randomBytes(32),
    host: `${HOST}:${port}`,
    pin,
  });
}

describe("enrollForTest", () => {
  it("enrolls when the fetched root matches the pin", async () => {
    const before = enrollCalls;
    const result = await enrollForTest({ token: token(spkiPin(ca.rootPem)), lookup });
    expect(enrollCalls).toBe(before + 1);
    expect(result.robot.name).toBe("Q-07");
    expect(result.rootPem.trim()).toBe(ca.rootPem.trim());
    expect(result.keyPem).toContain("PRIVATE KEY");
  });

  it("stops before the enrollment call when the pin does not match", async () => {
    const before = enrollCalls;
    const other = await makeTestCa();
    await expect(enrollForTest({ token: token(spkiPin(other.rootPem)), lookup })).rejects.toThrow(
      EnrollError,
    );
    expect(enrollCalls).toBe(before);
  });
});
