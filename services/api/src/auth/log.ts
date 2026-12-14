/**
 * The auth module's logger (F-04, Technical Plan §12): the OIDC fields are
 * redacted by exact key, so other modules' `state` and `err.code` stay visible.
 */
import { withExactRedaction, type Logger } from "@humanagi/shared";

export const AUTH_REDACTED_KEYS = [
  "code",
  "code_verifier",
  "state",
  "nonce",
  "sid",
  "id_token",
  "login_hint",
] as const;

export function authLog(logger: Pick<Logger, "debug" | "info" | "warn" | "error">) {
  return withExactRedaction(logger, AUTH_REDACTED_KEYS);
}
