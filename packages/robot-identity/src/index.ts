// Robot identity (F-07, ADR-0043): server-only; never imported by the console.
export { IdentityError, robotIdentity, robotUri, type RobotIdentity } from "./identity.js";
export {
  checkCsr,
  CsrError,
  csrPublicKeySha256,
  importSigningKey,
  issueRobotCertificate,
  type CsrErrorCode,
  type IssuedCertificate,
  type SigningCa,
} from "./profile.js";
export {
  decodeEnrollmentToken,
  encodeEnrollmentToken,
  secretHash,
  spkiPin,
  TOKEN_PREFIX,
  TokenFormatError,
  type EnrollmentToken,
  type TokenFormatErrorCode,
} from "./token.js";
