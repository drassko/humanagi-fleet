// The robot enrollment token (F-07, Technical Plan §4; ADR-0042):
//   hfe1.<tenant>.<token id>.<secret>.<robot host>.<pin>.<check>
// Seven fields separated by "."; no field contains a ".". The host is base64url,
// so a hostname's dots never split it. The check is the first 4 bytes of
// SHA-256 over the ASCII text before the final ".", so a mangled paste is
// caught before anything is sent.
import { createHash, X509Certificate } from "node:crypto";

export const TOKEN_PREFIX = "hfe1";

export interface EnrollmentToken {
  tenantId: string;
  tokenId: string;
  /** 32 random bytes; only its SHA-256 is stored. */
  secret: Buffer;
  /** The robot hostname and port, `name:port` (`[v6]:port` for an IPv6 address). */
  host: string;
  /** SHA-256 of the robot CA root's subject public key info, base64url (43 characters). */
  pin: string;
}

export type TokenFormatErrorCode = "bad-prefix" | "bad-field-count" | "bad-check" | "bad-field";

export class TokenFormatError extends Error {
  override name = "TokenFormatError";
  constructor(
    readonly code: TokenFormatErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const HEX32 = /^[0-9a-f]{32}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const HOST = /^(?:[^\s:[\]]+|\[[0-9A-Fa-f:.]+\]):[0-9]{1,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function check(body: string): string {
  return createHash("sha256").update(body, "ascii").digest().subarray(0, 4).toString("base64url");
}

function hex(uuid: string): string {
  if (!UUID.test(uuid)) throw new TokenFormatError("bad-field", "not a lowercase UUID");
  return uuid.replaceAll("-", "");
}

function dashed(h: string): string {
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function encodeEnrollmentToken(t: EnrollmentToken): string {
  if (t.secret.length !== 32) throw new TokenFormatError("bad-field", "the secret is not 32 bytes");
  if (!HOST.test(t.host)) throw new TokenFormatError("bad-field", "the host is not name:port");
  if (Buffer.from(t.pin, "base64url").length !== 32 || !B64URL.test(t.pin)) {
    throw new TokenFormatError("bad-field", "the pin is not a base64url SHA-256");
  }
  const body = [
    TOKEN_PREFIX,
    hex(t.tenantId),
    hex(t.tokenId),
    t.secret.toString("base64url"),
    Buffer.from(t.host, "utf8").toString("base64url"),
    t.pin,
  ].join(".");
  return `${body}.${check(body)}`;
}

export function decodeEnrollmentToken(text: string): EnrollmentToken {
  const trimmed = text.trim();
  const fields = trimmed.split(".");
  if (fields[0] !== TOKEN_PREFIX) {
    throw new TokenFormatError("bad-prefix", "not an enrollment token");
  }
  if (fields.length !== 7) {
    throw new TokenFormatError("bad-field-count", "an enrollment token has seven fields");
  }
  const [, tenant, tokenId, secret, host, pin, sum] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (check(trimmed.slice(0, trimmed.lastIndexOf("."))) !== sum) {
    throw new TokenFormatError("bad-check", "the token is mistyped");
  }
  if (!HEX32.test(tenant) || !HEX32.test(tokenId)) {
    throw new TokenFormatError("bad-field", "bad tenant or token ID");
  }
  const secretBytes = B64URL.test(secret) ? Buffer.from(secret, "base64url") : Buffer.alloc(0);
  if (secretBytes.length !== 32) throw new TokenFormatError("bad-field", "bad secret");
  const hostText = B64URL.test(host) ? Buffer.from(host, "base64url").toString("utf8") : "";
  if (!HOST.test(hostText)) throw new TokenFormatError("bad-field", "bad host");
  if (!B64URL.test(pin) || Buffer.from(pin, "base64url").length !== 32) {
    throw new TokenFormatError("bad-field", "bad pin");
  }
  return {
    tenantId: dashed(tenant),
    tokenId: dashed(tokenId),
    secret: secretBytes,
    host: hostText,
    pin,
  };
}

/** The pin of a CA certificate: SHA-256 of its subject public key info, base64url. */
export function spkiPin(certificatePem: string | Buffer): string {
  const spki = new X509Certificate(certificatePem).publicKey.export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(spki).digest("base64url");
}

/** SHA-256 of a token secret, as stored. */
export function secretHash(secret: Buffer): Buffer {
  return createHash("sha256").update(secret).digest();
}
