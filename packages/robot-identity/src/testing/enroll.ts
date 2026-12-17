// The test enrollment client (F-07, Technical Plan §9; ADR-0042): proves the
// enrollment contract end to end. For tests only: the field client is F-33's.
//
// 1. Decode the token. 2. Fetch the CA chain from the robot hostname without
// verifying the server, and compare the root's public key with the token's
// pin. 3. Only on a match, enroll over TLS 1.3 trusting that root, with
// hostname checking.
import { X509Certificate, type webcrypto } from "node:crypto";
import { request, type RequestOptions } from "node:https";
import type { LookupFunction } from "node:net";
import { decodeEnrollmentToken, spkiPin } from "../token.js";
import { makeTestCsr } from "./csr.js";

type CryptoKeyPair = webcrypto.CryptoKeyPair;

export class EnrollError extends Error {
  override name = "EnrollError";
  constructor(
    readonly code: "pin-mismatch" | "http",
    message: string,
    readonly status?: number,
    readonly problem?: unknown,
  ) {
    super(message);
  }
}

export interface EnrollResult {
  certificatePem: string;
  chainPem: string;
  rootPem: string;
  keyPem: string;
  keys: CryptoKeyPair;
  robot: { id: string; tenantId: string; name: string };
  notAfter: string;
}

interface Reply {
  status: number;
  body: string;
}

function call(opts: RequestOptions, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(opts, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function splitPem(chain: string): string[] {
  return chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

function hostAndPort(host: string): { hostname: string; port: number } {
  const at = host.lastIndexOf(":");
  return { hostname: host.slice(0, at).replace(/^\[|\]$/g, ""), port: Number(host.slice(at + 1)) };
}

export async function enrollForTest(opts: {
  token: string;
  /** Reuse a key pair (a retry); otherwise a new P-256 key. */
  keys?: CryptoKeyPair;
  /** Resolves the robot hostname (tests map robots.localhost to 127.0.0.1). */
  lookup?: LookupFunction;
}): Promise<EnrollResult> {
  const token = decodeEnrollmentToken(opts.token);
  const { hostname, port } = hostAndPort(token.host);
  const base: RequestOptions = {
    hostname,
    port,
    servername: hostname,
    minVersion: "TLSv1.3",
    ...(opts.lookup ? { lookup: opts.lookup } : {}),
  };

  // Unverified on purpose: the answer is checked against the pin below.
  const ca = await call({
    ...base,
    method: "GET",
    path: "/v1/robot-enrollment/ca",
    rejectUnauthorized: false,
  });
  if (ca.status !== 200) throw new EnrollError("http", `CA fetch answered ${ca.status}`, ca.status);
  const chain = splitPem(ca.body);
  const rootPem = chain[chain.length - 1];
  if (rootPem === undefined || spkiPin(rootPem) !== token.pin) {
    throw new EnrollError("pin-mismatch", "the server's CA does not match the token's pin");
  }
  new X509Certificate(rootPem); // must parse

  const csr = await makeTestCsr(opts.keys ? { keys: opts.keys } : {});
  const body = JSON.stringify({ token: opts.token, csr: csr.csrPem });
  const res = await call(
    {
      ...base,
      method: "POST",
      path: "/v1/robot-enrollment",
      ca: rootPem,
      rejectUnauthorized: true,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
    },
    body,
  );
  if (res.status !== 200) {
    let problem: unknown;
    try {
      problem = JSON.parse(res.body);
    } catch {
      problem = res.body;
    }
    throw new EnrollError("http", `enrollment answered ${res.status}`, res.status, problem);
  }
  const answer = JSON.parse(res.body) as {
    certificate: string;
    chain: string;
    robot: EnrollResult["robot"];
    notAfter: string;
  };
  return {
    certificatePem: answer.certificate,
    chainPem: answer.chain,
    rootPem,
    keyPem: csr.keyPem,
    keys: csr.keys,
    robot: answer.robot,
    notAfter: answer.notAfter,
  };
}
