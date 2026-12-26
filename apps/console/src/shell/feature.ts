import type { Capability, PlatformCapability } from "@humanagi/shared/access";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

/** One feature: its route and its nav item come from this descriptor (F-02, Technical Plan §3). */
export interface FeatureDescriptor {
  id: string;
  path: string;
  capability: Capability | PlatformCapability;
  nav: { label: string; icon: LucideIcon; group: "main" | "admin"; order: number };
  /** The page, loaded lazily as its own chunk. */
  load: () => Promise<{ default: ComponentType }>;
  /**
   * F-10: pages under this feature, with path parameters and no nav item
   * (`/fleet/$robotId`). They share the feature's capability gate.
   */
  children?: readonly FeatureChild[];
}

/** A page under a feature: its full path, which may hold `$parameters`, and its page. */
export interface FeatureChild {
  path: string;
  load: () => Promise<{ default: ComponentType }>;
  /**
   * F-15a (plan item 30): a capability of its own, beyond the feature's; the
   * page renders Not found without it (hidden, not disabled).
   */
  capability?: Capability;
  /** F-15a: check `capability` at the route's `$siteId` (canAtSite), not anywhere in the tenant. */
  atSite?: boolean;
}
