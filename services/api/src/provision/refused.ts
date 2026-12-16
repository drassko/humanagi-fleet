/**
 * A refusal the operator can act on (exit 1 at the command line, a 4xx problem
 * in the console), as opposed to a failure (exit 2, a 5xx). Each carries a
 * stable code (F-39 Technical Plan §3); the command line adds flag hints when
 * it prints one, and the broker maps the code to the API's problem type. Its
 * own module, so the database helpers can raise it without importing the
 * provisioning service.
 */

/** The §3 codes, plus the command line's own refusals. */
export const REFUSAL_CODES = [
  "alias-taken",
  "name-taken",
  "tenant-exists",
  "domains-differ",
  "domain-taken",
  "email-domain-not-allowed",
  "pending-elsewhere",
  "tenant-has-admins",
  "tenant-not-active",
  "tenant-not-found",
  "in-progress",
  "email-invalid",
  "alias-invalid",
  "name-invalid",
  "domains-required",
  // Only the bootstrap commands reach these.
  "account-exists",
  "person-not-found",
  "person-ambiguous",
] as const;

export type RefusalCode = (typeof REFUSAL_CODES)[number];

/** Plain messages, with no command-line flag text (cli.ts adds the hints). */
const MESSAGES: Record<RefusalCode, string> = {
  "alias-taken": "The alias already belongs to another tenant",
  "name-taken": "A tenant with that name already exists with another alias",
  "tenant-exists": "This tenant is already active",
  "domains-differ": "The tenant is being set up with other email domains",
  "domain-taken": "An email domain already belongs to another tenant",
  "email-domain-not-allowed": "The email is outside the tenant's email domains and has no account",
  "pending-elsewhere": "The email has a pending invitation from another tenant",
  "tenant-has-admins": "The tenant already has an active tenant admin",
  "tenant-not-active": "The tenant is not active",
  "tenant-not-found": "No such tenant",
  "in-progress": "The same request is already running",
  "email-invalid": "The email address is not valid",
  "alias-invalid": "The alias must be lower-case letters, digits and hyphens",
  "name-invalid": "The name must be 1 to 200 characters, and first and last name are required",
  "domains-required": "At least one email domain is required",
  "account-exists": "The email already has an account that this command did not create",
  "person-not-found": "No person has that email address",
  "person-ambiguous": "Several people have that email address; reset by Keycloak is needed",
};

/** The plain message of a refusal code (the console shows it as the problem's detail). */
export function refusalMessage(code: RefusalCode): string {
  return MESSAGES[code];
}

export class ProvisionRefused extends Error {
  override name = "ProvisionRefused";
  readonly code: RefusalCode;

  constructor(code: RefusalCode, message?: string, options?: ErrorOptions) {
    super(message ?? MESSAGES[code], options);
    this.code = code;
  }
}

export function isRefusalCode(value: unknown): value is RefusalCode {
  return typeof value === "string" && (REFUSAL_CODES as readonly string[]).includes(value);
}
