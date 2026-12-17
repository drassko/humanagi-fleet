// A robot CA made in memory, for tests only (F-07): a root and an intermediate,
// as the development and production robot CAs have, plus certificates with any
// SANs and usage, for the identity parser's negative cases and test servers.
import { webcrypto } from "node:crypto";
// @peculiar/x509 uses tsyringe, which needs the Reflect metadata polyfill first.
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import type { SigningCa } from "../profile.js";

type CryptoKeyPair = webcrypto.CryptoKeyPair;

// Node's WebCrypto. Keys cross into @peculiar/x509 with `as never`: its types use the global
// CryptoKey, which is the DOM's when a package (the console's e2e) compiles with the DOM lib.
x509.cryptoProvider.set(webcrypto as never);

const EC_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNING = { name: "ECDSA", hash: "SHA-256" } as const;
const DAY_MS = 86_400_000;

export interface TestKeyPair {
  keys: CryptoKeyPair;
  /** The private key, PKCS #8 PEM. */
  keyPem: string;
}

export async function makeKeyPair(): Promise<TestKeyPair> {
  const keys = await webcrypto.subtle.generateKey(EC_P256, true, ["sign", "verify"]);
  const pkcs8 = await webcrypto.subtle.exportKey("pkcs8", keys.privateKey);
  return { keys, keyPem: x509.PemConverter.encode(pkcs8, "PRIVATE KEY") };
}

export interface TestCa {
  rootPem: string;
  intermediatePem: string;
  /** The intermediate, as the signer reads it. */
  signing: SigningCa;
  /** Intermediate then root, as `GET /v1/robot-enrollment/ca` serves it. */
  chainPem: string;
  /** A certificate from the intermediate with exactly these SANs and usage; a new key each time. */
  certificate(opts: {
    uris?: string[];
    dns?: string[];
    usage: "clientAuth" | "serverAuth" | "both";
    notAfter?: Date;
  }): Promise<{ certPem: string; keyPem: string }>;
}

async function caCert(
  name: string,
  keys: CryptoKeyPair,
  issuer: { name: string; keys: CryptoKeyPair; cert?: x509.X509Certificate },
  days: number,
): Promise<x509.X509Certificate> {
  const now = Date.now();
  return x509.X509CertificateGenerator.create({
    serialNumber: "01",
    subject: `CN=${name}`,
    issuer: `CN=${issuer.name}`,
    notBefore: new Date(now - DAY_MS),
    notAfter: new Date(now + days * DAY_MS),
    signingAlgorithm: SIGNING,
    publicKey: keys.publicKey as never,
    signingKey: issuer.keys.privateKey as never,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true,
      ),
      // Needed under the DOM lib (the console's e2e compiles this file); unnecessary under Node's alone.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey as never),
      ...(issuer.cert ? [await x509.AuthorityKeyIdentifierExtension.create(issuer.cert)] : []),
    ],
  });
}

/** A root (10 years) and an intermediate (3 years), ECDSA P-256. */
export async function makeTestCa(): Promise<TestCa> {
  const root = await makeKeyPair();
  const inter = await makeKeyPair();
  const rootName = "HumanAGI Fleet TEST robot root";
  const interName = "HumanAGI Fleet TEST robot intermediate";
  const rootCert = await caCert(rootName, root.keys, { name: rootName, keys: root.keys }, 3650);
  const interCert = await caCert(
    interName,
    inter.keys,
    { name: rootName, keys: root.keys, cert: rootCert },
    3 * 365,
  );
  const rootPem = rootCert.toString("pem");
  const intermediatePem = interCert.toString("pem");
  let serial = 2;
  return {
    rootPem,
    intermediatePem,
    signing: { certPem: intermediatePem, keyPem: inter.keyPem },
    chainPem: `${intermediatePem}\n${rootPem}\n`,
    async certificate(opts) {
      const leaf = await makeKeyPair();
      const names: x509.JsonGeneralName[] = [
        ...(opts.uris ?? []).map((value) => ({ type: "url" as const, value })),
        ...(opts.dns ?? []).map((value) => ({ type: "dns" as const, value })),
      ];
      const usages = {
        clientAuth: [x509.ExtendedKeyUsage.clientAuth],
        serverAuth: [x509.ExtendedKeyUsage.serverAuth],
        both: [x509.ExtendedKeyUsage.clientAuth, x509.ExtendedKeyUsage.serverAuth],
      }[opts.usage];
      const now = Date.now();
      const cert = await x509.X509CertificateGenerator.create({
        serialNumber: (serial++).toString(16).padStart(2, "0"),
        subject: "CN=test leaf",
        issuer: interCert.subject,
        notBefore: new Date(now - DAY_MS),
        notAfter: opts.notAfter ?? new Date(now + 30 * DAY_MS),
        signingAlgorithm: SIGNING,
        publicKey: leaf.keys.publicKey as never,
        signingKey: inter.keys.privateKey as never,
        extensions: [
          new x509.BasicConstraintsExtension(false, undefined, true),
          new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
          new x509.ExtendedKeyUsageExtension(usages),
          ...(names.length > 0 ? [new x509.SubjectAlternativeNameExtension(names)] : []),
          await x509.AuthorityKeyIdentifierExtension.create(interCert),
        ],
      });
      return { certPem: `${cert.toString("pem")}\n${intermediatePem}\n`, keyPem: leaf.keyPem };
    },
  };
}
