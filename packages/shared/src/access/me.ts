/**
 * The `GET /v1/me` response and the console's lenient check of it (F-02,
 * Technical Plan §1). No TypeBox here: TypeBox 1.4.9 probes `new Function`
 * before its first check, which a `script-src 'self'` policy reports as a
 * violation. The strict schema the API uses is in `../access-schema/`.
 */
import {
  isPlatformRole,
  isTenantRole,
  type PlatformRole,
  type TenantRole,
} from "./capabilities.js";

/** A role grant; `siteId: null` means every site, including future ones. */
export interface Grant {
  role: TenantRole;
  siteId: string | null;
}

/** Display settings, stored on the server since F-04 (§9). */
export interface MeSettings {
  theme: "dark" | "light";
  navCollapsed: boolean;
}

export interface MeResponse {
  /** `email` is null when the identity provider supplies none (F-04 §9). */
  person: { id: string; name: string; email: string | null };
  platform: { roles: PlatformRole[] };
  /**
   * The tenant of the current session; null for a platform session. `alias`
   * is its organization alias, used to sign in again to the same tenant.
   */
  tenant: null | { id: string; name: string; alias: string; grants: Grant[] };
  /** Null when the person has saved none yet. */
  settings: MeSettings | null;
}

/** The settings in a body, or null when absent or not usable (an older API answers none). */
function readSettings(value: unknown): MeSettings | null {
  if (!isRecord(value)) return null;
  const { theme, navCollapsed } = value;
  if ((theme !== "dark" && theme !== "light") || typeof navCollapsed !== "boolean") return null;
  return { theme, navCollapsed };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a `/v1/me` body the console can use, or returns null. Unknown
 * properties are ignored and roles the console does not know are dropped, so a
 * console left open across an upgrade keeps working when the API adds a field
 * or a role. Anything the console cannot use is rejected.
 */
export function parseMeClient(body: unknown): MeResponse | null {
  if (!isRecord(body)) return null;

  const person = body["person"];
  if (!isRecord(person)) return null;
  const { id, name, email } = person;
  if (typeof id !== "string" || typeof name !== "string") return null;
  if (typeof email !== "string" && email !== null) return null;

  const platform = body["platform"];
  if (!isRecord(platform) || !Array.isArray(platform["roles"])) return null;
  const platformRoles: PlatformRole[] = [];
  for (const role of platform["roles"] as unknown[]) {
    if (typeof role !== "string") return null;
    if (isPlatformRole(role)) platformRoles.push(role);
  }

  const tenantBody = body["tenant"];
  let tenant: MeResponse["tenant"] = null;
  if (tenantBody !== null) {
    if (!isRecord(tenantBody)) return null;
    const { id: tenantId, name: tenantName, alias, grants } = tenantBody;
    if (typeof tenantId !== "string" || typeof tenantName !== "string") return null;
    if (typeof alias !== "string") return null;
    if (!Array.isArray(grants)) return null;
    const known: Grant[] = [];
    for (const grant of grants as unknown[]) {
      if (!isRecord(grant)) return null;
      const { role, siteId } = grant;
      if (typeof role !== "string") return null;
      if (typeof siteId !== "string" && siteId !== null) return null;
      if (isTenantRole(role)) known.push({ role, siteId });
    }
    tenant = { id: tenantId, name: tenantName, alias, grants: known };
  }

  return {
    person: { id, name, email },
    platform: { roles: platformRoles },
    tenant,
    settings: readSettings(body["settings"]),
  };
}
