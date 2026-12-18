/**
 * The console's route tree (F-02, Technical Plan §2; F-04 §10): root,
 * `/signed-out`, `/no-access` (a refused sign-in), the `_app` gate that loads
 * `/v1/me` (a 401 shows Signed out), and the `_shell` layout with the landing,
 * catch-all and feature routes. Errors are caught in three ways: `_app` for a
 * failed `/v1/me` (Can't load); each `_shell` child route for an error in a
 * page (in the shell); anything above a page — the Shell, `_app`, the root —
 * as the full-page Something went wrong.
 */
import { accessState, isSignInRefusal } from "@humanagi/shared/access";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  useSearch,
  type RouterHistory,
} from "@tanstack/react-router";
import { SearchX } from "lucide-react";
import { useEffect, type ComponentType } from "react";
import { readLoaded, setLoaded } from "./api";
import type { FeatureDescriptor } from "./feature";
import { loadedOf, MeLoadError, meQueryOptions, type MeSource } from "./me";
import { LiveProvider, type CreateLiveClient } from "./LiveProvider";
import { buildFeatureRoutes, landingPath, MeContext, NotFound } from "./registry";
import { signOut } from "./session";
import { syncSettingsOnLoad } from "./settings";
import { useTheme } from "./ThemeProvider";
import { DefaultShell, type ShellProps } from "./Shell";
import { FullPageState } from "./states/FullPageState";
import {
  CantLoad,
  InShellError,
  LoadingPage,
  NoAccess,
  reloadPage,
  SignedOutPage,
  SignInRefusedPage,
  SomethingWentWrongPage,
  StartPage,
} from "./states/states";

export interface AppRouterOptions {
  features: readonly FeatureDescriptor[];
  source: MeSource;
  queryClient: QueryClient;
  /** Replaced in tests (a Shell that throws). */
  Shell?: ComponentType<ShellProps>;
  /** A memory history in tests. */
  history?: RouterHistory;
  /** The live client (F-10); tests pass a fake. */
  createLiveClient?: CreateLiveClient;
}

function RouteError({ error }: { error: unknown }) {
  return <InShellError error={error} />;
}

function FullPageNotFound() {
  return (
    <FullPageState
      icon={SearchX}
      title="Page not found"
      actions={[
        { children: "Go to the landing page", variant: "primary", onClick: () => reloadPage("/") },
      ]}
    >
      <p className="text-body text-hf-primary">
        This page doesn&apos;t exist or isn&apos;t available to you.
      </p>
    </FullPageState>
  );
}

export function createAppRouter({
  features,
  source,
  queryClient,
  Shell = DefaultShell,
  history,
  createLiveClient,
}: AppRouterOptions) {
  const doSignOut = () =>
    void signOut({
      queryClient,
      navigateToSignedOut: () => router.navigate({ to: "/signed-out" }),
    });

  const rootRoute = createRootRoute({
    component: Outlet,
    errorComponent: ({ error }) => <SomethingWentWrongPage error={error} />,
    notFoundComponent: FullPageNotFound,
  });

  const signedOutRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/signed-out",
    component: () => <SignedOutPage loaded={readLoaded()} />,
  });

  function NoAccessRoute() {
    const search: Record<string, unknown> = useSearch({ strict: false });
    const reason = search["reason"];
    return (
      <SignInRefusedPage
        reason={isSignInRefusal(reason) ? reason : null}
        loaded={readLoaded()}
        onSignOut={doSignOut}
      />
    );
  }

  const noAccessRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/no-access",
    component: NoAccessRoute,
  });

  const isUnauthenticated = (error: unknown) =>
    error instanceof MeLoadError && error.status === 401;

  function AppLayout() {
    const { data: me, error } = useQuery(meQueryOptions(source));
    const { setTheme } = useTheme();
    const serverTheme = me?.settings?.theme;
    useEffect(() => {
      // A new answer from the server sets the theme state (beforeLoad already
      // painted it); a change the person makes afterwards is not undone.
      if (serverTheme !== undefined) setTheme(serverTheme, { save: false });
    }, [serverTheme, setTheme]);
    // The session ended while the tab was open (the periodic refresh got 401).
    if (isUnauthenticated(error)) return <SignedOutPage loaded={readLoaded()} />;
    if (me === undefined) return <LoadingPage />;
    if (accessState(me) === "none") return <NoAccess me={me} onSignOut={doSignOut} />;
    // F-10: live updates for a tenant session; keyed by tenant, so a switch
    // stops one client and starts the next. A platform session has none.
    const tenantId = accessState(me) === "tenant" ? (me.tenant?.id ?? null) : null;
    return (
      <MeContext value={me}>
        {tenantId === null ? (
          <Outlet />
        ) : (
          <LiveProvider
            key={tenantId}
            {...(createLiveClient === undefined ? {} : { createClient: createLiveClient })}
          >
            <Outlet />
          </LiveProvider>
        )}
      </MeContext>
    );
  }

  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_app",
    pendingComponent: LoadingPage,
    beforeLoad: async () => {
      const me = await queryClient.ensureQueryData(meQueryOptions(source));
      // Every later request of this page carries this context (F-04 §2).
      setLoaded(loadedOf(me));
      // The server's settings win; the first sign-in uploads the cached ones (§9).
      const settings = syncSettingsOnLoad(me.settings);
      document.documentElement.dataset.theme = settings.theme;
      return { me };
    },
    errorComponent: ({ error }) =>
      isUnauthenticated(error) ? (
        <SignedOutPage loaded={readLoaded()} />
      ) : error instanceof MeLoadError ? (
        <CantLoad
          error={error}
          attempt={async () => {
            await source();
          }}
          onSignOut={doSignOut}
        />
      ) : (
        <SomethingWentWrongPage error={error} />
      ),
    component: AppLayout,
  });

  const shellRoute = createRoute({
    getParentRoute: () => appRoute,
    id: "_shell",
    component: () => <Shell features={features} onSignOut={doSignOut} />,
    errorComponent: ({ error }) => <SomethingWentWrongPage error={error} />,
  });

  const landingRoute = createRoute({
    getParentRoute: () => shellRoute,
    path: "/",
    beforeLoad: ({ context }) => {
      const to = landingPath(features, context.me);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack Router's redirect() is thrown by design
      if (to !== null) throw redirect({ to });
    },
    component: StartPage,
    errorComponent: RouteError,
  });

  const splatRoute = createRoute({
    getParentRoute: () => shellRoute,
    path: "$",
    component: NotFound,
    errorComponent: RouteError,
  });

  const routeTree = rootRoute.addChildren([
    signedOutRoute,
    noAccessRoute,
    appRoute.addChildren([
      shellRoute.addChildren([
        landingRoute,
        splatRoute,
        ...buildFeatureRoutes(features, shellRoute),
      ]),
    ]),
  ]);

  const router = createRouter({
    routeTree,
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
    ...(history === undefined ? {} : { history }),
  });
  return router;
}
