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
}
