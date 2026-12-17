import "reflect-metadata";
import { X509Certificate } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { beforeAll, describe, expect, it } from "vitest";
import { robotIdentity } from "./identity.js";
import { CsrError, csrPublicKeySha256, issueRobotCertificate } from "./profile.js";
import { makeTestCa, type TestCa } from "./testing/ca.js";
import { makeTestCsr } from "./testing/csr.js";

const TENANT = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "0b000000-0000-4000-8000-000000000001";

let ca: TestCa;

beforeAll(async () => {
  ca = await makeTestCa();
});

async function issue(csrPem: string, now?: Date) {
  return issueRobotCertificate({
    csrPem,
    tenantId: TENANT,
    robotId: ROBOT,
    ca: ca.signing,
    ...(now ? { now } : {}),
  });
}

describe("the robot certificate profile", () => {
  it("issues exactly the profile, signed by the intermediate", async () => {
    const csr = await makeTestCsr();
    const now = new Date("2026-12-17T10:00:00Z");
    const issued = await issue(csr.csrPem, now);
    const cert = new X509Certificate(issued.certificatePem);

    expect(cert.verify(new X509Certificate(ca.intermediatePem).publicKey)).toBe(true);
    expect(cert.subject).toBe(`CN=${ROBOT}`);
    expect(cert.subjectAltName).toBe(`URI:urn:humanagi:tenant:${TENANT}:robot:${ROBOT}`);
    expect(cert.ca).toBe(false);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]); // clientAuth only
    expect(robotIdentity(issued.certificatePem)).toEqual({ tenantId: TENANT, robotId: ROBOT });
    expect(new Date(cert.validFrom).getTime()).toBe(now.getTime() - 3_600_000);
    expect(new Date(cert.validTo).getTime()).toBe(now.getTime() + 365 * 86_400_000);
    expect(issued.notAfter.getTime()).toBe(now.getTime() + 365 * 86_400_000);

    const parsed = new x509.X509Certificate(issued.certificatePem);
    const basic = parsed.getExtension(x509.BasicConstraintsExtension);
    expect(basic?.critical).toBe(true);
    const usage = parsed.getExtension(x509.KeyUsagesExtension);
    expect(usage?.critical).toBe(true);
    expect(usage?.usages).toBe(x509.KeyUsageFlags.digitalSignature);
    expect(parsed.getExtension(x509.SubjectKeyIdentifierExtension)).not.toBeNull();
    expect(parsed.getExtension(x509.AuthorityKeyIdentifierExtension)).not.toBeNull();

    expect(issued.serialHex).toMatch(/^[4-7][0-9a-f]{31}$/);
    expect(issued.fingerprintSha256).toHaveLength(32);
    expect(issued.publicKeySha256.equals(await csrPublicKeySha256(csr.csrPem))).toBe(true);
    expect(issued.issuerKeyId).toMatch(/^[0-9a-f]+$/);
  });

  it("ignores the subject, SANs, usages and CA flag the request asks for", async () => {
    const csr = await makeTestCsr({
      subject: "CN=evil",
      sans: [
        { type: "dns", value: "robot-link" },
        { type: "ip", value: "10.0.0.1" },
        { type: "url", value: "urn:humanagi:tenant:other:robot:other" },
      ],
      extensions: [
        new x509.BasicConstraintsExtension(true, 1, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      ],
    });
    const cert = new X509Certificate((await issue(csr.csrPem)).certificatePem);
    expect(cert.subject).toBe(`CN=${ROBOT}`);
    expect(cert.subjectAltName).toBe(`URI:urn:humanagi:tenant:${TENANT}:robot:${ROBOT}`);
    expect(cert.ca).toBe(false);
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.2"]);
  });

  it("refuses RSA and P-384 keys", async () => {
    for (const keyAlgorithm of ["RSA", "P-384"] as const) {
      const csr = await makeTestCsr({ keyAlgorithm });
      await expect(issue(csr.csrPem)).rejects.toMatchObject({ code: "key-type-unsupported" });
    }
  });

  it("refuses a request whose signature does not verify, or that cannot be read", async () => {
    // The last byte of a request is inside its signature: flipping it keeps the
    // request readable but makes the signature wrong.
    const der = Buffer.from(
      new x509.Pkcs10CertificateRequest((await makeTestCsr()).csrPem).rawData,
    );
    der[der.length - 1] = (der[der.length - 1] ?? 0) ^ 0x01;
    const pem = x509.PemConverter.encode(der, "CERTIFICATE REQUEST");
    await expect(issue(pem)).rejects.toMatchObject({ code: "csr-invalid" });
    await expect(issue("not a request")).rejects.toBeInstanceOf(CsrError);
  });

  it("never ends after the intermediate", async () => {
    const interEnd = new X509Certificate(ca.intermediatePem).validToDate;
    const late = new Date(interEnd.getTime() - 30 * 86_400_000);
    const issued = await issue((await makeTestCsr()).csrPem, late);
    expect(issued.notAfter.getTime()).toBe(interEnd.getTime());
  });

  // Each signing costs a few milliseconds; 200 keeps the test well inside CI's
  // budget while a fixed or low-entropy serial would still collide at once.
  it("gives every certificate a different serial", { timeout: 30_000 }, async () => {
    const csr = await makeTestCsr();
    const serials = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      serials.add((await issue(csr.csrPem)).serialHex);
    }
    expect(serials.size).toBe(200);
  });
});
