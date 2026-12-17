/**
 * The guard on state-changing routes (F-04, Technical Plan §4): the request
 * must come from the console's own origin and carry JSON or no body. The
 * callback is the one exception: Keycloak posts a form to it, and it checks the
 * login cookie's `state` instead.
 */
import type { IncomingHttpHeaders } from "node:http";

export const STATE_CHANGING: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Routes outside the guard, each with its reason. A registry test keeps this list exact. */
export const CSRF_EXEMPT: readonly { method: string; url: string; reason: string }[] = [
  {
    method: "POST",
    url: "/v1/auth/callback",
    reason: "Keycloak's form post; protected by the sealed login cookie's state",
  },
  {
    method: "POST",
    url: "/v1/robot-enrollment",
    reason: "robot enrollment: no cookie, authenticated by the token (F-07, ADR-0042)",
  },
];

export function isCsrfExempt(method: string, url: string): boolean {
  return CSRF_EXEMPT.some((r) => r.method === method && r.url === url);
}

function hasBody(headers: IncomingHttpHeaders): boolean {
  const length = headers["content-length"];
  return headers["transfer-encoding"] !== undefined || (length !== undefined && length !== "0");
}

/** Why the request is refused, or null when it passes. */
export function csrfRefusal(headers: IncomingHttpHeaders, publicOrigin: string): string | null {
  const site = headers["sec-fetch-site"];
  if (site !== undefined) {
    if (site !== "same-origin") return "sec-fetch-site";
  } else if (headers["origin"] !== publicOrigin) {
    return "origin";
  }
  if (hasBody(headers)) {
    const type = (headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "application/json") return "content-type";
  }
  return null;
}
