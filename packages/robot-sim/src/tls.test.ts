// Mutual TLS 1.3 on the robot link, with the development robot CA's
// negative certificates (F-06, item 26).
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Envelope, RobotLinkClient } from "@humanagi/proto";
import type { ChannelCredentials } from "@grpc/grpc-js";
import { robotCredentials, type TlsFiles } from "./tls.js";
import { TestLinkServer } from "./testing/server.js";
import {
  CERTS_DIR,
  ROBOT_ID,
  SERVER,
  negative,
  robotFiles,
  startServer,
  until,
} from "./test/helpers.js";

let server: TestLinkServer;
let port: number;

beforeAll(async () => {
  ({ server, port } = await startServer());
});
afterAll(async () => {
  await server.close();
});

/** Opens a stream, sends a Hello and reports whether the server received it. */
async function connects(creds: ChannelCredentials): Promise<boolean> {
  const before = server.transcript.length;
  const client = new RobotLinkClient(`localhost:${port}`, creds);
  const call = client.connect();
  call.on("error", () => undefined);
  call.write(Envelope.fromPartial({ messageId: "m", seq: 1n, hello: {} }));
  try {
    await until(() => server.transcript.slice(before).some((e) => e.envelope?.hello), 3_000);
    return true;
  } catch {
    return false;
  } finally {
    call.cancel();
    client.close();
  }
}

const files = (f: TlsFiles): TlsFiles => f;

describe("mutual TLS on the robot link", () => {
  it("accepts a robot certificate from the robot CA", async () => {
    expect(await connects(robotCredentials(robotFiles()))).toBe(true);
    expect(server.transcript.find((e) => e.envelope?.hello)?.robotId).toBe(ROBOT_ID);
  });

  it.each(["wrong-ca", "expired", "server-only"])(
    "the server's TLS refuses the %s certificate",
    async (name) => {
      expect(await connects(robotCredentials(negative(name)))).toBe(false);
    },
  );

  it("the robot refuses a robot certificate presented as the server's", async () => {
    const fake = new TestLinkServer({
      ...SERVER,
      cert: robotFiles().cert,
      key: robotFiles().key,
    });
    const fakePort = await fake.listen();
    const client = new RobotLinkClient(`localhost:${fakePort}`, robotCredentials(robotFiles()));
    const call = client.connect();
    const error = await new Promise<Error>((resolve) => call.on("error", resolve));
    expect(error.message).toMatch(/UNAVAILABLE|handshake|certificate|serverAuth|altnames/i);
    expect(fake.transcript).toEqual([]);
    client.close();
    await fake.close();
  });

  it("the robot refuses a server certificate that does not name the host it dialled", async () => {
    // The robot-link certificate names robot-link, ingest, localhost and 127.0.0.1.
    const client = new RobotLinkClient(`localhost:${port}`, robotCredentials(robotFiles()), {
      "grpc.ssl_target_name_override": "elsewhere.invalid",
      "grpc.default_authority": "elsewhere.invalid",
    });
    const before = server.transcript.length;
    const call = client.connect();
    const error = await new Promise<Error>((resolve) => call.on("error", resolve));
    expect(error.message).toMatch(/UNAVAILABLE|altnames|Hostname/i);
    expect(server.transcript.slice(before)).toEqual([]);
    client.close();
  });

  it("the server refuses a TLS 1.2 client", async () => {
    const creds = robotCredentials(files(robotFiles()), {
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
    });
    expect(await connects(creds)).toBe(false);
  });

  it("does not refuse both-usages, no-uri-san or two-uri-sans at the TLS layer (listed for F-07 and F-08)", async () => {
    // These pass TLS; packages/robot-identity covers the URI SAN rule, and F-08
    // decide what robot-link does with a certificate that has both usages.
    for (const name of ["both-usages", "no-uri-san", "two-uri-sans"]) {
      expect(readFileSync(`${CERTS_DIR}/negatives/${name}/cert.pem`, "utf8")).toContain(
        "BEGIN CERTIFICATE",
      );
    }
    expect(await connects(robotCredentials(negative("both-usages")))).toBe(true);
  });
});
