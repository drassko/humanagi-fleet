// The robot certificate profile and signer core (F-07, Technical Plan §6;
// ADR-0041): version 3; subject CN=<robot id>, whatever the CSR asks; exactly
// one URI SAN naming tenant and robot; CA:false; digitalSignature; clientAuth
// only; key identifiers; a random positive 128-bit serial; valid from one hour
// ago (robot clocks are not synchronised) for 365 days, never past the issuing
// CA's own end. Every extension the CSR requests is ignored.
import { createHash, randomBytes, webcrypto } from "node:crypto";
// @peculiar/x509 uses tsyringe, which needs the Reflect metadata polyfill first.
import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { robotUri } from "./identity.js";

type CryptoKey = webcrypto.CryptoKey;

// Node's WebCrypto. Keys cross into @peculiar/x509 with `as never`: its types use the global
// CryptoKey, which is the DOM's when a package (the console's e2e) compiles with the DOM lib.
x509.cryptoProvider.set(webcrypto as never);

const EC_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNING = { name: "ECDSA", hash: "SHA-256" } as const;
const HOUR_MS = 3_600_000;
const LIFETIME_MS = 365 * 24 * HOUR_MS;

export type CsrErrorCode = "csr-invalid" | "key-type-unsupported";

export class CsrError extends Error {
  override name = "CsrError";
  constructor(
    readonly code: CsrErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface SigningCa {
  /** The issuing CA's certificate (the intermediate), PEM. */
  certPem: string;
  /** Its private key, PKCS #8 PEM, ECDSA P-256. */
  keyPem: string;
}

export interface IssuedCertificate {
  certificatePem: string;
  serialHex: string;
  fingerprintSha256: Buffer;
  publicKeySha256: Buffer;
  notBefore: Date;
  notAfter: Date;
  issuerKeyId: string;
}

/** Reads a PKCS #8 PEM ECDSA P-256 private key for signing. */
export async function importSigningKey(keyPem: string): Promise<CryptoKey> {
  const der = Buffer.from(
    keyPem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, ""),
    "base64",
  );
  return webcrypto.subtle.importKey("pkcs8", der, EC_P256, false, ["sign"]);
}

/** Checks a CSR: it parses, its signature verifies, and its key is ECDSA P-256. */
export async function checkCsr(csrPem: string): Promise<x509.Pkcs10CertificateRequest> {
  let csr: x509.Pkcs10CertificateRequest;
  try {
    csr = new x509.Pkcs10CertificateRequest(csrPem);
  } catch {
    throw new CsrError("csr-invalid", "the certificate request cannot be read");
  }
  const algorithm = csr.publicKey.algorithm as { name?: string; namedCurve?: string };
  if (algorithm.name !== "ECDSA" || algorithm.namedCurve !== "P-256") {
    throw new CsrError("key-type-unsupported", "the key must be ECDSA P-256");
  }
  let valid: boolean;
  try {
    valid = await csr.verify();
  } catch {
    valid = false;
  }
  if (!valid) throw new CsrError("csr-invalid", "the certificate request's signature is not valid");
  return csr;
}

function randomSerial(): string {
  const bytes = randomBytes(16);
  bytes[0] = ((bytes[0] ?? 0) & 0x7f) | 0x40; // positive, and always 16 bytes long
  return bytes.toString("hex");
}

/** Issues a robot certificate to the profile, for a CSR already checked or not. */
export async function issueRobotCertificate(input: {
  csrPem: string;
  tenantId: string;
  robotId: string;
  ca: SigningCa;
  now?: Date;
}): Promise<IssuedCertificate> {
  const csr = await checkCsr(input.csrPem);
  const caCert = new x509.X509Certificate(input.ca.certPem);
  const caKey = await importSigningKey(input.ca.keyPem);
  const now = input.now ?? new Date();
  const notBefore = new Date(now.getTime() - HOUR_MS);
  const notAfter = new Date(Math.min(now.getTime() + LIFETIME_MS, caCert.notAfter.getTime()));
  // The CSR's public key object; the generator and the key identifier take it as is.
  const publicKey = csr.publicKey;
  const serialHex = randomSerial();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: serialHex,
    subject: `CN=${input.robotId}`,
    issuer: caCert.subject,
    notBefore,
    notAfter,
    signingAlgorithm: SIGNING,
    publicKey,
    signingKey: caKey as never,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth]),
      new x509.SubjectAlternativeNameExtension([
        { type: "url", value: robotUri(input.tenantId, input.robotId) },
      ]),
      await x509.SubjectKeyIdentifierExtension.create(publicKey),
      await x509.AuthorityKeyIdentifierExtension.create(caCert),
    ],
  });
  const ski = caCert.getExtension(x509.SubjectKeyIdentifierExtension);
  return {
    certificatePem: cert.toString("pem"),
    serialHex,
    fingerprintSha256: createHash("sha256").update(Buffer.from(cert.rawData)).digest(),
    publicKeySha256: createHash("sha256").update(Buffer.from(csr.publicKey.rawData)).digest(),
    notBefore,
    notAfter,
    issuerKeyId: ski?.keyId ?? "",
  };
}

/** SHA-256 of a CSR's subject public key info: what an enrollment token is bound to. */
export async function csrPublicKeySha256(csrPem: string): Promise<Buffer> {
  const csr = await checkCsr(csrPem);
  return createHash("sha256").update(Buffer.from(csr.publicKey.rawData)).digest();
}
