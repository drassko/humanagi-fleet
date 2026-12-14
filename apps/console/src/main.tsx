import "./index.css";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { productionFeatures } from "./features";
import type { DevHooks } from "./shell/dev-hooks";
import type { FeatureDescriptor } from "./shell/feature";
import { fetchMe, type MeSource } from "./shell/me";
import { createAppRouter } from "./shell/router";
import { ThemeProvider } from "./shell/ThemeProvider";
import { TopLevelBoundary } from "./shell/TopLevelBoundary";

async function start(): Promise<void> {
  let source: MeSource = fetchMe;
  let preview: readonly FeatureDescriptor[] = [];
  let devHooks: DevHooks | null = null;
  // Dev-only code enters only here; `vite build` drops this branch (Technical Plan §6).
  if (import.meta.env.DEV) {
    const dev = await import("./dev/index");
    source = dev.meSource;
    preview = dev.previewFeatures;
    devHooks = dev.devHooks;
  }

  const queryClient = new QueryClient();
  const router = createAppRouter({
    features: [...productionFeatures, ...preview],
    source,
    queryClient,
    devHooks,
  });

  const root = document.getElementById("root");
  if (root === null) throw new Error("Missing #root element");
  createRoot(root).render(
    <StrictMode>
      <TopLevelBoundary>
        {/* Base UI's <style> elements are off; their rules are in the design system's CSS. */}
        <CSPProvider disableStyleElements>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <RouterProvider router={router} />
            </ThemeProvider>
          </QueryClientProvider>
        </CSPProvider>
      </TopLevelBoundary>
    </StrictMode>,
  );
}

void start();
