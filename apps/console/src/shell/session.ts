/**
 * Signing in and out across tabs (F-04, Technical Plan §10). There is one
 * session cookie per browser: a sign-in in one tab replaces the session in
 * all of them. The tab that completes a sign-in lands with `signed_in=1`; it
 * strips that and tells the other tabs, which reload on it.
 */
import type { QueryClient } from "@tanstack/react-query";
import { apiFetch, navigation, setLoaded } from "./api";

export const SESSION_CHANNEL = "humanagi.session";
const SIGNED_IN = "signed_in";

interface SessionMessage {
  type: "signed-in";
}

function channel(): BroadcastChannel | null {
  return typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(SESSION_CHANNEL);
}

/** On start: if this page ends a sign-in, strip the marker and tell the other tabs. */
export function announceSignIn(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(SIGNED_IN)) return;
  url.searchParams.delete(SIGNED_IN);
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  const ch = channel();
  ch?.postMessage({ type: "signed-in" } satisfies SessionMessage);
  ch?.close();
}

/** Reloads this tab when another tab completes a sign-in. Returns the unsubscribe. */
export function reloadOnSignIn(reload: () => void = () => navigation.reload()): () => void {
  const ch = channel();
  if (ch === null) return () => undefined;
  ch.onmessage = (event: MessageEvent<Partial<SessionMessage>>) => {
    if (event.data.type === "signed-in") reload();
  };
  return () => ch.close();
}

/**
 * Sign out: ends our session, then Keycloak's (its logout page returns to
 * `/signed-out`). If the API cannot be reached, the console still shows
 * Signed out; Keycloak's session then ends at its idle limit and cannot sign
 * anyone in without the password (§5).
 */
export async function signOut({
  queryClient,
  navigateToSignedOut,
}: {
  queryClient: QueryClient;
  navigateToSignedOut: () => Promise<void>;
}): Promise<void> {
  let logoutUrl: string | null = null;
  try {
    const response = await apiFetch("/v1/auth/logout", { method: "POST" });
    if (response.ok) {
      const body = (await response.json()) as { logoutUrl?: unknown };
      if (typeof body.logoutUrl === "string") logoutUrl = body.logoutUrl;
    }
  } catch {
    // Unreachable: show Signed out below.
  }
  queryClient.removeQueries({ queryKey: ["me"] });
  setLoaded(null);
  if (logoutUrl !== null) navigation.assign(logoutUrl);
  else await navigateToSignedOut();
}
