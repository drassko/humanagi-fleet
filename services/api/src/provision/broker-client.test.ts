// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * The HTTP broker client's platform verbs (F-39, plan item 22) against a local
 * plain-HTTP server: the request ID header, the answer, and the error mapping.
 * Mutual TLS is probed by check-isolation.sh.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BrokerTimeout,
  BrokerUnavailable,
  createBrokerClient,
  PLATFORM_VERBS,
  ProvisionRefusedError,
  type BrokerClient,
} from "./broker-client.js";

let server: Server;
let client: BrokerClient;
let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void;
let seen: { path: string; requestId: string | undefined; body: unknown }[];

beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const id = req.headers["x-request-id"];
      seen.push({
        path: req.url ?? "",
        requestId: typeof id === "string" ? id : undefined,
        body: JSON.parse(body) as unknown,
      });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  client = createBrokerClient({
    url: `http://127.0.0.1:${port}`,
    cert: Buffer.from(""),
    key: Buffer.from(""),
    ca: Buffer.from(""),
    timeoutMs: 1000,
    platformTimeoutMs: 200,
  });
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const answer = (status: number, json: unknown, headers: Record<string, string> = {}) => {
  handler = (_req, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(json));
  };
};

const body = {
  actorId: "2c3d4e5f-0000-4000-8000-000000000002",
  name: "Acme Plant",
  alias: "acme",
  emailDomains: ["acme.example"],
  admin: { email: "ana@acme.example", firstName: "Ana", lastName: "Admin" },
};

describe("the platform verbs", () => {
  it("sends the request ID and returns the answer", async () => {
    const created = {
      tenantId: "1c2d3e4f-0000-4000-8000-000000000001",
      personId: body.actorId,
      link: "https://console.example.test/v1/auth/login",
      code: null,
      invitedUntil: "2026-12-23T10:00:00.000Z",
    };
    answer(200, created);
    expect(await client.createTenant("req-1", body)).toEqual(created);
    expect(seen).toEqual([{ path: PLATFORM_VERBS.createTenant, requestId: "req-1", body }]);
    answer(200, []);
    expect(await client.listTenants("req-2")).toEqual([]);
    expect(seen[1]).toEqual({ path: PLATFORM_VERBS.listTenants, requestId: "req-2", body: {} });
  });

  it("maps a refusal to ProvisionRefusedError with its code", async () => {
    answer(409, { error: "refused", code: "tenant-exists" });
    const err = await client.createTenant("req-1", body).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProvisionRefusedError);
    expect((err as ProvisionRefusedError).code).toBe("tenant-exists");
  });

  it("treats an unknown refusal code as unavailable", async () => {
    answer(409, { error: "refused", code: "made-up" });
    await expect(client.createTenant("req-1", body)).rejects.toBeInstanceOf(BrokerUnavailable);
  });

  it("maps 503 to BrokerUnavailable with Retry-After, and 502 without", async () => {
    answer(503, { error: "busy" }, { "retry-after": "5" });
    const busy = await client.listTenants("req-1").catch((e: unknown) => e);
    expect(busy).toBeInstanceOf(BrokerUnavailable);
    expect(busy).not.toBeInstanceOf(BrokerTimeout);
    expect((busy as BrokerUnavailable).retryAfter).toBe(5);
    answer(502, { error: "failed" });
    const failed = await client.listTenants("req-1").catch((e: unknown) => e);
    expect((failed as BrokerUnavailable).retryAfter).toBeUndefined();
  });

  it("maps a timeout to BrokerTimeout", async () => {
    handler = () => undefined; // never answers
    await expect(client.listTenants("req-1")).rejects.toBeInstanceOf(BrokerTimeout);
  });
});
