/**
 * The feature registry: routes and nav from one descriptor list, with the two
 * gates (F-02, Technical Plan §3). The registration gate is the list itself;
 * the capability gate hides nav items and renders Not found on their routes.
 * The API enforces access; the console only hides.
 */
import type { NavItem } from "@humanagi/design-system";
import {
  accessState,
  canAnywhere,
  canAtSite,
  isCapability,
  isPlatformCapability,
  platformCan,
  type Capability,
  type MeResponse,
  type PlatformCapability,
} from "@humanagi/shared/access";
import { createRoute, useNavigate, useParams, type AnyRoute } from "@tanstack/react-router";
import { createContext, lazy, Suspense, useContext, type ComponentType } from "react";
import type { FeatureChild, FeatureDescriptor } from "./feature";
import { InShellError, NotFoundPage } from "./states/states";

export { isChunkLoadError } from "./states/states";

/** The person, for everything inside `_app`. */
export const MeContext = createContext<MeResponse | null>(null);

export function useMe(): MeResponse {
  const me = useContext(MeContext);
  if (me === null) throw new Error("useMe outside _app");
  return me;
}

/** The capability gate's one check. A platform person never holds a tenant capability. */
export function consoleCan(me: MeResponse, c: Capability | PlatformCapability): boolean {
  if (isPlatformCapability(c)) return platformCan(me.platform.roles, c);
  if (accessState(me) === "platform" || me.tenant === null) return false;
  return canAnywhere(me.tenant.grants, c);
}

/** Throws on a duplicate id or path, or a capability outside the shared vocabulary. */
export function validateFeatures(features: readonly FeatureDescriptor[]): void {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const feature of features) {
    if (ids.has(feature.id)) throw new Error(`Duplicate feature id: ${feature.id}`);
    if (!isCapability(feature.capability) && !isPlatformCapability(feature.capability)) {
      throw new Error(`Unknown capability for ${feature.id}: ${String(feature.capability)}`);
    }
    ids.add(feature.id);
    for (const path of [feature.path, ...(feature.children ?? []).map((c) => c.path)]) {
      if (paths.has(path)) throw new Error(`Duplicate feature path: ${path}`);
      if (path !== feature.path && !path.startsWith(`${feature.path}/`)) {
        throw new Error(`A child of ${feature.id} must be under ${feature.path}: ${path}`);
      }
      paths.add(path);
    }
  }
}

/** Visible features in nav order: the main group (ungrouped in SideNav) before Admin. */
function visible(features: readonly FeatureDescriptor[], me: MeResponse): FeatureDescriptor[] {
  const groupRank = { main: 0, admin: 1 } as const;
  return features
    .filter((feature) => consoleCan(me, feature.capability))
    .sort((a, b) => groupRank[a.nav.group] - groupRank[b.nav.group] || a.nav.order - b.nav.order);
}

/** SideNav items and groups for the person; the Admin heading appears only with an item. */
export function navFor(
  features: readonly FeatureDescriptor[],
  me: MeResponse,
): { items: NavItem[]; groups: { id: string; label: string; itemIds: string[] }[] } {
  const shown = visible(features, me);
  const items = shown.map((feature) => ({
    id: feature.id,
    label: feature.nav.label,
    icon: feature.nav.icon,
    href: feature.path,
  }));
  const adminIds = shown.filter((feature) => feature.nav.group === "admin").map((f) => f.id);
  return {
    items,
    groups: adminIds.length === 0 ? [] : [{ id: "admin", label: "Admin", itemIds: adminIds }],
  };
}

/** Where `/` goes: the first item the person can use, or null for Start. */
export function landingPath(features: readonly FeatureDescriptor[], me: MeResponse): string | null {
  return visible(features, me)[0]?.path ?? null;
}

const lazyPages = new WeakMap<FeatureDescriptor | FeatureChild, ComponentType>();

function lazyPage(feature: FeatureDescriptor | FeatureChild): ComponentType {
  let page = lazyPages.get(feature);
  if (page === undefined) {
    // React.lazy, not lazyRouteComponent (which may reload the page by itself):
    // a failed chunk reaches the route's in-shell error page, and nothing loops.
    page = lazy(feature.load);
    lazyPages.set(feature, page);
  }
  return page;
}

/** In-shell Not found with its way out. */
export function NotFound() {
  const navigate = useNavigate();
  return <NotFoundPage onGoToLanding={() => void navigate({ to: "/" })} />;
}

/**
 * F-15a (plan item 30): a child page's own capability, anywhere in the tenant
 * or, with `atSite`, at the route's `$siteId`.
 */
export function childAllowed(
  me: MeResponse,
  child: FeatureChild | undefined,
  siteId: string | undefined,
): boolean {
  if (child?.capability === undefined) return true;
  if (child.atSite !== true) return consoleCan(me, child.capability);
  if (siteId === undefined || accessState(me) === "platform" || me.tenant === null) return false;
  return canAtSite(me.tenant.grants, child.capability, siteId);
}

/** A feature's page (or one of its children), or Not found when the person lacks its capability. */
export function FeaturePage({
  feature,
  child,
}: {
  feature: FeatureDescriptor;
  child?: FeatureChild;
}) {
  const me = useMe();
  const params: Record<string, string | undefined> = useParams({ strict: false });
  if (!consoleCan(me, feature.capability)) return <NotFound />;
  if (!childAllowed(me, child, params["siteId"])) return <NotFound />;
  const Page = lazyPage(child ?? feature);
  return (
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
}

function RouteError({ error }: { error: unknown }) {
  return <InShellError error={error} />;
}

/** One route per descriptor under `_shell`, each with the in-shell error page. */
export function buildFeatureRoutes(
  features: readonly FeatureDescriptor[],
  shellRoute: AnyRoute,
): AnyRoute[] {
  validateFeatures(features);
  return features.flatMap((feature) => [
    createRoute({
      getParentRoute: () => shellRoute,
      path: feature.path,
      component: () => <FeaturePage feature={feature} />,
      errorComponent: RouteError,
    }),
    // Children are siblings under the shell, so the parent page is not their layout.
    ...(feature.children ?? []).map((child) =>
      createRoute({
        getParentRoute: () => shellRoute,
        path: child.path,
        component: () => <FeaturePage feature={feature} child={child} />,
        errorComponent: RouteError,
      }),
    ),
  ]);
}
