/**
 * What every route declares about sign-in (F-04, Technical Plan §3), checked at
 * startup by the route registry beside `audit`.
 */
import { ADMIN_ONLY_CAPABILITIES, isCapability, type Capability } from "@humanagi/shared/access";

export interface CapabilityDeclaration {
  name: Capability;
  /** `tenant`: an action on the tenant as a whole; `site`: at the site named by `siteParam`. */
  level: "tenant" | "site";
  /** The route parameter holding the site ID (site level only). */
  siteParam?: string;
}

export type AuthDeclaration =
  | "public"
  | { authority: "any" }
  | { authority: "platform"; mfa: true }
  | { authority: "tenant"; capability?: CapabilityDeclaration; mfa?: boolean };

/** Throws when a declaration is missing or breaks a rule of §3. */
export function checkAuthDeclaration(method: string, url: string, decl: unknown): void {
  const where = `Route ${method} ${url}`;
  if (decl === undefined) throw new Error(`${where} must declare config.auth`);
  if (decl === "public") return;
  if (typeof decl !== "object" || decl === null)
    throw new Error(`${where} has an invalid config.auth`);
  const d = decl as { authority?: unknown; mfa?: unknown; capability?: unknown };
  if (d.authority === "any") return;
  if (d.authority === "platform") {
    if (d.mfa !== true) throw new Error(`${where} is a platform route and must set mfa: true`);
    return;
  }
  if (d.authority !== "tenant") throw new Error(`${where} declares an unknown authority`);
  if (d.capability === undefined) return;
  const cap = d.capability as Partial<CapabilityDeclaration>;
  if (!isCapability(cap.name)) {
    throw new Error(`${where} declares an unknown capability ${String(cap.name)}`);
  }
  if (cap.level !== "tenant" && cap.level !== "site") {
    throw new Error(`${where} declares capability ${cap.name} without a level`);
  }
  if (cap.level === "site" && (typeof cap.siteParam !== "string" || cap.siteParam === "")) {
    throw new Error(`${where} declares a site-level capability without siteParam`);
  }
  const adminOnly = ADMIN_ONLY_CAPABILITIES[
    cap.level === "tenant" ? "tenantLevel" : "siteLevel"
  ].includes(cap.name);
  if (adminOnly && d.mfa !== true) {
    throw new Error(`${where} needs admin-only ${cap.name} and must set mfa: true`);
  }
}
