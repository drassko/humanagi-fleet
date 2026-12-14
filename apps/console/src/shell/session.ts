import type { QueryClient } from "@tanstack/react-query";
import type { DevHooks } from "./dev-hooks";

/**
 * Sign out (F-02). Shows Signed out first, then drops the cached person (so the
 * page that is leaving does not load it again), then runs the dev hook. The
 * theme and nav settings stay: they belong to the browser. F-04 replaces the
 * body with Keycloak's end-session redirect.
 */
export async function signOut({
  queryClient,
  navigateToSignedOut,
  devHooks,
}: {
  queryClient: QueryClient;
  navigateToSignedOut: () => Promise<void>;
  devHooks: DevHooks | null;
}): Promise<void> {
  await navigateToSignedOut();
  queryClient.removeQueries({ queryKey: ["me"] });
  devHooks?.onSignOut?.();
}
