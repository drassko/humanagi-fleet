/** Renders the real router for component tests (F-02 router and Shell tests). */
import type { MeResponse } from "@humanagi/shared/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import type { ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FeatureDescriptor } from "../shell/feature";
import type { CreateLiveClient } from "../shell/LiveProvider";
import type { MeSource } from "../shell/me";
import { createAppRouter } from "../shell/router";
import type { ShellProps } from "../shell/Shell";
import { ThemeProvider } from "../shell/ThemeProvider";
import { fakeLive } from "./fake-live";

let mounted: { root: Root; container: HTMLElement } | null = null;

export function unmountApp(): void {
  if (mounted === null) return;
  mounted.root.unmount();
  mounted.container.remove();
  mounted = null;
}

export function renderApp({
  path = "/",
  me,
  source,
  features = [],
  Shell,
  live = fakeLive(),
}: {
  /** The live client's factory; a fake that opens no socket by default (F-10). */
  live?: { create: CreateLiveClient };
  path?: string;
  me?: MeResponse;
  source?: MeSource;
  features?: readonly FeatureDescriptor[];
  Shell?: ComponentType<ShellProps>;
}) {
  unmountApp();
  const meSource: MeSource =
    source ?? (() => (me === undefined ? Promise.reject(new Error("no me")) : Promise.resolve(me)));
  const queryClient = new QueryClient();
  const router = createAppRouter({
    features,
    source: meSource,
    queryClient,
    ...(Shell === undefined ? {} : { Shell }),
    history: createMemoryHistory({ initialEntries: [path] }),
    createLiveClient: live.create,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  root.render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <RouterProvider router={router} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
  mounted = { root, container };
  return { router, queryClient, container, live };
}
