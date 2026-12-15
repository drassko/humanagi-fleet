/**
 * The one credential step shared by the bootstrap commands (F-04, Technical
 * Plan §8): a one-time code that meets the realm's password policy, set as a
 * Keycloak temporary password with the required actions UPDATE_PASSWORD and
 * CONFIGURE_TOTP. The code is returned once and printed once; it is never
 * logged. F-31 reuses this step for further invitations (ADR-0033).
 */
import { randomInt } from "node:crypto";
import type { KeycloakAdmin } from "../keycloak/admin-client.js";
import { REALM } from "../keycloak/realm/spec.js";

/** No 0/O, 1/l/I: the code is read from a terminal and typed by a person. */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
export const CODE_LENGTH = 20;

/**
 * 20 characters from the unambiguous alphabet: about 116 bits. The realm policy
 * is `length(14) and notUsername and notEmail and passwordHistory(3)`; a random
 * code of this length is never a username or an email.
 */
export function generateCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1)
    code += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  return code;
}

export const REQUIRED_ACTIONS = ["UPDATE_PASSWORD", "CONFIGURE_TOTP"] as const;

/**
 * Sets a new temporary password and the required actions on a Keycloak user.
 * `totp: false` (F-31: invitees without a tenant_admin grant) leaves out
 * CONFIGURE_TOTP, so the person sets up no authenticator at first sign-in.
 */
export async function setOneTimeCode(
  kc: KeycloakAdmin,
  userId: string,
  code: string = generateCode(),
  options: { totp?: boolean } = {},
): Promise<string> {
  const path = `/${REALM}/users/${userId}`;
  const user = (await kc.get<Record<string, unknown>>(path)).body;
  const actions = options.totp === false ? ["UPDATE_PASSWORD"] : [...REQUIRED_ACTIONS];
  await kc.put(path, { ...user, requiredActions: actions });
  await kc.put(`${path}/reset-password`, { type: "password", value: code, temporary: true });
  return code;
}
