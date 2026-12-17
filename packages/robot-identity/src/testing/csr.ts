// Certificate requests for tests (F-07): valid ones, and ones the signer must
// refuse or ignore (other key types, requested SANs, usages or CA:true).
import { webcrypto } from "node:crypto";
// @peculiar/x509 uses tsyringe, which needs the Reflect metadata polyfill first.
import "reflect-metadata";
import * as x509 from "@peculiar/x509";

type CryptoKeyPair = webcrypto.CryptoKeyPair;

// Node's WebCrypto. Keys cross into @peculiar/x509 with `as never`: its types use the global
// CryptoKey, which is the DOM's when a package (the console's e2e) compiles with the DOM lib.
x509.cryptoProvider.set(webcrypto as never);

export type TestKeyAlgorithm = "P-256" | "P-384" | "RSA";

const ALGORITHMS: Record<TestKeyAlgorithm, { gen: object; sign: object }> = {
  "P-256": {
    gen: { name: "ECDSA", namedCurve: "P-256" },
    sign: { name: "ECDSA", hash: "SHA-256" },
  },
  "P-384": {
    gen: { name: "ECDSA", namedCurve: "P-384" },
    sign: { name: "ECDSA", hash: "SHA-384" },
  },
  RSA: {
    gen: {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    sign: { name: "RSASSA-PKCS1-v1_5" },
  },
};

export interface TestCsr {
  csrPem: string;
  keys: CryptoKeyPair;
  /** The private key, PKCS #8 PEM. */
  keyPem: string;
}

/** A certificate request; `keys` reuses a pair (a retry with the same key). */
export async function makeTestCsr(
  opts: {
    keyAlgorithm?: TestKeyAlgorithm;
    keys?: CryptoKeyPair;
    subject?: string;
    sans?: x509.JsonGeneralName[];
    extensions?: x509.Extension[];
  } = {},
): Promise<TestCsr> {
  const algorithm = ALGORITHMS[opts.keyAlgorithm ?? "P-256"];
  const keys =
    opts.keys ??
    (await webcrypto.subtle.generateKey(algorithm.gen as webcrypto.EcKeyGenParams, true, [
      "sign",
      "verify",
    ]));
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: opts.subject ?? "CN=test robot",
    keys: keys as never,
    signingAlgorithm: algorithm.sign as webcrypto.EcdsaParams,
    extensions: [
      ...(opts.sans ? [new x509.SubjectAlternativeNameExtension(opts.sans)] : []),
      ...(opts.extensions ?? []),
    ],
  });
  const pkcs8 = await webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
  return {
    csrPem: csr.toString("pem"),
    keys,
    keyPem: x509.PemConverter.encode(pkcs8, "PRIVATE KEY"),
  };
}
