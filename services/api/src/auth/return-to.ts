/**
 * Where the browser goes after a sign-in (F-04, Technical Plan §2). Only a path
 * on the console's own origin is kept; anything else becomes `/`. Every bypass
 * form has a test in return-to.test.ts.
 */

/** Query parameters the console itself uses and may carry through a sign-in. None in M1. */
export const CONSOLE_QUERY_PARAMS: readonly string[] = [];

const SIGNED_IN = "signed_in";

/** Raw characters refused before parsing: backslash, controls, encoded `/` or `\`. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const REFUSED_RAW = /[\\\u0000-\u001f\u007f]|%2f|%5c/i;

function underApiOrKeycloak(pathname: string): boolean {
  return ["/v1", "/auth"].some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/** The path (and allowed query) to return to, or `/`. */
export function safeReturnTo(raw: string | undefined, publicOrigin: string): string {
  if (raw === undefined || raw === "" || REFUSED_RAW.test(raw)) return "/";
  let url: URL;
  try {
    url = new URL(raw, publicOrigin);
  } catch {
    return "/";
  }
  if (url.origin !== new URL(publicOrigin).origin) return "/";
  if (underApiOrKeycloak(url.pathname)) return "/";
  for (const key of url.searchParams.keys()) {
    if (key !== SIGNED_IN && !CONSOLE_QUERY_PARAMS.includes(key)) return "/";
  }
  url.searchParams.delete(SIGNED_IN);
  return `${url.pathname}${url.search}`;
}

/** Appends `signed_in=1`, which the console strips after telling its other tabs (§10). */
export function withSignedIn(path: string): string {
  const url = new URL(path, "https://console.invalid");
  url.searchParams.set(SIGNED_IN, "1");
  return `${url.pathname}${url.search}`;
}
