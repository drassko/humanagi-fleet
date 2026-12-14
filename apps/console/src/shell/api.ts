/**
 * Calls to the API from the console (F-04, Technical Plan §10). Every request
 * carries `X-HF-Context` for the authority this tab loaded, so a tab left open
 * across another person's sign-in cannot act in the new session: the API then
 * answers `session-changed` and the tab reloads. `step-up-required` sends the
 * browser to sign in again with the second factor.
 */

/**
 * What this page loaded. The header comes only from the page's own load (in
 * memory): after a reload, `/v1/me` goes out without it and loads whatever
 * session the browser now has. The copy in sessionStorage only chooses which
 * sign-in a signed-out tab offers.
 */
export type Loaded =
  { authority: "platform" } | { authority: "tenant"; tenantId: string; alias: string };

const LOADED_KEY = "humanagi.loaded";

export const PROBLEM = {
  sessionChanged: "urn:humanagi:problem:session-changed",
  stepUpRequired: "urn:humanagi:problem:step-up-required",
} as const;

export function readLoaded(): Loaded | null {
  try {
    const raw = sessionStorage.getItem(LOADED_KEY);
    if (raw === null) return null;
    const value = JSON.parse(raw) as Partial<{
      authority: string;
      tenantId: string;
      alias: string;
    }>;
    if (value.authority === "platform") return { authority: "platform" };
    if (
      value.authority === "tenant" &&
      typeof value.tenantId === "string" &&
      typeof value.alias === "string"
    ) {
      return { authority: "tenant", tenantId: value.tenantId, alias: value.alias };
    }
  } catch {
    // Storage unavailable or unreadable: nothing is loaded.
  }
  return null;
}

let loadedHere: Loaded | null = null;

/** Records what this page loaded (from `/v1/me`). */
export function setLoaded(loaded: Loaded | null): void {
  loadedHere = loaded;
  writeLoaded(loaded);
}

/** What this page loaded, or null before `/v1/me` answered. */
export function loadedHereNow(): Loaded | null {
  return loadedHere;
}

function writeLoaded(loaded: Loaded | null): void {
  try {
    if (loaded === null) sessionStorage.removeItem(LOADED_KEY);
    else sessionStorage.setItem(LOADED_KEY, JSON.stringify(loaded));
  } catch {
    // Without storage the tab still works; a reload offers intent=auto.
  }
}

/** The `X-HF-Context` value for what this tab loaded. */
export function contextOf(loaded: Loaded | null): string | null {
  if (loaded === null) return null;
  return loaded.authority === "platform" ? "platform" : `tenant:${loaded.tenantId}`;
}

/** Pages that end a session or a sign-in; a sign-in from them returns to the landing page. */
const LEAVE_PAGES = new Set(["/signed-out", "/no-access"]);

/** The path and query the browser is on (the `return_to` of a sign-in). */
export function currentPath(): string {
  const url = new URL(window.location.href);
  if (LEAVE_PAGES.has(url.pathname)) return "/";
  url.searchParams.delete("signed_in");
  return `${url.pathname}${url.search}`;
}

/** A sign-in link (§2). `platform: true` asks for the platform whatever was loaded. */
export function signInUrl(
  options: { loaded?: Loaded | null; platform?: boolean; stepUp?: boolean; returnTo?: string } = {},
): string {
  const loaded = options.loaded === undefined ? (loadedHere ?? readLoaded()) : options.loaded;
  const params = new URLSearchParams();
  if (options.platform === true || loaded?.authority === "platform") {
    params.set("intent", "platform");
  } else if (loaded?.authority === "tenant") {
    params.set("intent", "tenant");
    params.set("org", loaded.alias);
  } else {
    params.set("intent", "auto");
  }
  if (options.stepUp === true) params.set("step_up", "1");
  params.set("return_to", options.returnTo ?? currentPath());
  return `/v1/auth/login?${params.toString()}`;
}

/** Replaced in tests; a full page load, so the console starts on what is deployed now. */
export const navigation = {
  assign(url: string): void {
    window.location.assign(url);
  },
  reload(): void {
    window.location.reload();
  },
};

async function problemType(response: Response): Promise<string | undefined> {
  if (!(response.headers.get("content-type") ?? "").includes("application/problem+json"))
    return undefined;
  try {
    const body: unknown = await response.clone().json();
    const type = (body as { type?: unknown } | null)?.type;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `fetch` for the API. `background` marks a request nobody asked for (the
 * periodic refresh), which does not count as activity (§1).
 */
export async function apiFetch(
  path: string,
  init: RequestInit = {},
  options: { background?: boolean } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const context = contextOf(loadedHere);
  if (context !== null) headers.set("X-HF-Context", context);
  if (options.background === true) headers.set("X-HF-Background", "1");
  const response = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (response.status === 409 || response.status === 403) {
    const type = await problemType(response);
    if (type === PROBLEM.sessionChanged) navigation.reload();
    if (type === PROBLEM.stepUpRequired) navigation.assign(signInUrl({ stepUp: true }));
  }
  return response;
}
