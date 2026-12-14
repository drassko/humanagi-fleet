/**
 * The login cookie `__Secure-hf_login` (F-04, Technical Plan §1): the state of
 * one sign-in in progress, sealed as an encrypted JWT (`dir`, `A256GCM`) under
 * AUTH_COOKIE_KEY, valid 600 s. Nothing is stored in the database for a
 * sign-in that never completes.
 */
import { EncryptJWT, jwtDecrypt } from "jose";

export const LOGIN_COOKIE = "__Secure-hf_login";
export const LOGIN_COOKIE_PATH = "/v1/auth/";
export const LOGIN_TTL_S = 600;

export type Intent = "auto" | "tenant" | "platform";

export interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  intent: Intent;
  /** The organization alias asked for (`intent=tenant`). */
  org: string | null;
  returnTo: string;
  /** The scope of the first request; the step-up repeats it. */
  scope: string;
  /** When the sign-in started (epoch seconds); kept by the step-up rewrite. */
  startedAt: number;
  /** Whether this leg's authorization request sent `acr_values=mfa`. */
  mfaRequested: boolean;
  /** Set once the sign-in has made its one step-up: the first leg's person and organization. */
  stepUpOf: { personId: string; orgAlias: string | null } | null;
}

export async function sealLogin(state: LoginState, key: Buffer, now: Date): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return new EncryptJWT({ login: state })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt(iat)
    .setExpirationTime(iat + LOGIN_TTL_S)
    .encrypt(key);
}

/** The sealed state, or null when it is missing, tampered with, expired or malformed. */
export async function openLogin(
  token: string | undefined,
  key: Buffer,
  now: Date,
): Promise<LoginState | null> {
  if (token === undefined || token === "") return null;
  try {
    const { payload } = await jwtDecrypt(token, key, {
      currentDate: now,
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    });
    const login = payload["login"];
    return isLoginState(login) ? login : null;
  } catch {
    return null;
  }
}

function isLoginState(v: unknown): v is LoginState {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  const strings = ["state", "nonce", "verifier", "returnTo", "scope"];
  if (!strings.every((k) => typeof s[k] === "string" && s[k] !== "")) return false;
  if (!["auto", "tenant", "platform"].includes(s["intent"] as string)) return false;
  if (s["org"] !== null && typeof s["org"] !== "string") return false;
  if (typeof s["startedAt"] !== "number" || typeof s["mfaRequested"] !== "boolean") return false;
  const first = s["stepUpOf"];
  if (first === null) return true;
  if (typeof first !== "object" || first === undefined) return false;
  const f = first as Record<string, unknown>;
  return (
    typeof f["personId"] === "string" &&
    (f["orgAlias"] === null || typeof f["orgAlias"] === "string")
  );
}
