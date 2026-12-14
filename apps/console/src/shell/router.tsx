/**
 * The console's route tree (F-02, Technical Plan §2): root, `/signed-out`, the
 * `_app` gate that loads `/v1/me`, and the `_shell` layout with the landing,
 * catch-all and feature routes. Errors are caught in three ways: `_app` for a
 * failed `/v1/me` (Can't load); each `_shell` child route for an error in a
 * page (in the shell); anything above a page — the Shell, `_app`, the root —
 * as the full-page Something went wrong.
 */
import { accessState } from "@humanagi/shared/access";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  type RouterHistory,
} from "@tanstack/react-router";
import { SearchX } from "lucide-react";
import type { ComponentType } from "react";
import type { DevHooks } from "./dev-hooks";
import { NoPersonaChosen } from "./dev-hooks";
import type { FeatureDescriptor } from "./feature";
import { MeLoadError, meQueryOptions, type MeSource } from "./me";
import { buildFeatureRoutes, landingPath, MeContext, NotFound } from "./registry";
import { signOut } from "./session";
import { DefaultShell, type ShellProps } from "./Shell";
import { FullPageState } from "./states/FullPageState";
import {
  CantLoad,
  InShellError,
  LoadingPage,
  NoAccess,
  reloadPage,
  SignedOutPage,
  SomethingWentWrongPage,
  StartPage,
} from "./states/states";

export interface AppRouterOptions {
  features: readonly FeatureDescriptor[];
  source: MeSource;
  queryClient: QueryClient;
  devHooks: DevHooks | null;
  /** Replaced in tests (a Shell that throws). */
  Shell?: ComponentType<ShellProps>;
  /** A memory history in tests. */
  history?: RouterHistory;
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
  devHooks,
  Shell = DefaultShell,
  history,
}: AppRouterOptions) {
  const doSignOut = () =>
    void signOut({
      queryClient,
      navigateToSignedOut: () => router.navigate({ to: "/signed-out" }),
      devHooks,
    });

  const rootRoute = createRootRoute({
    component: Outlet,
    errorComponent: ({ error }) => <SomethingWentWrongPage error={error} />,
    notFoundComponent: FullPageNotFound,
  });

  const SignedOutExtra = devHooks?.SignedOutExtra;
  const signedOutRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/signed-out",
    component: () => (
      <SignedOutPage {...(SignedOutExtra === undefined ? {} : { extra: <SignedOutExtra /> })} />
    ),
  });

  function AppLayout() {
    const { data: me } = useQuery(meQueryOptions(source));
    if (me === undefined) return <LoadingPage />;
    if (accessState(me) === "none") return <NoAccess me={me} onSignOut={doSignOut} />;
    return (
      <MeContext value={me}>
        <Outlet />
      </MeContext>
    );
  }

  const appRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_app",
    pendingComponent: LoadingPage,
    beforeLoad: async () => {
      try {
        return { me: await queryClient.ensureQueryData(meQueryOptions(source)) };
      } catch (error) {
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- TanStack Router's redirect() is thrown by design
        if (error instanceof NoPersonaChosen) throw redirect({ to: "/signed-out" });
        throw error;
      }
    },
    errorComponent: ({ error }) =>
      error instanceof MeLoadError ? (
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
    component: () => <Shell features={features} devHooks={devHooks} onSignOut={doSignOut} />,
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
