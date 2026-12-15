/**
 * The reason codes of a refused sign-in (F-04 §2, the outcome table). The API
 * redirects to `/no-access?reason=<code>`; the console shows one sentence per
 * code. A closed list: a later item adds codes, never renames one (rule 18).
 */
export const SIGN_IN_REFUSALS = [
  "login_expired",
  "login_error",
  "idp_unavailable",
  "stale_authentication",
  "code_expired",
  "step_up_failed",
  "step_up_mismatch",
  "no_platform_access",
  "no_organization",
  "ambiguous_organization",
  "organization_mismatch",
  "tenant_unavailable",
  "no_membership",
  // F-31 (Technical Plan §7): an invitation past its expiry.
  "invitation_expired",
] as const;
export type SignInRefusal = (typeof SIGN_IN_REFUSALS)[number];

export function isSignInRefusal(value: unknown): value is SignInRefusal {
  return (SIGN_IN_REFUSALS as readonly unknown[]).includes(value);
}
