/**
 * Invitation constants shared by the tenant routes, the repair step and the
 * provisioning service (F-31 §4; F-39 plan item 12).
 */

/** How long an invitation lasts (F-31 decision 6). */
export const INVITATION_DAYS = 7;

/**
 * The advisory-lock key for one email in one tenant. A tenant admin's invite
 * and a super admin's re-invite of the same email take the same key, so they
 * exclude each other.
 */
export const emailKey = (tenantId: string, email: string | null): string =>
  `humanagi.invite:${tenantId}:${(email ?? "").toLowerCase()}`;
