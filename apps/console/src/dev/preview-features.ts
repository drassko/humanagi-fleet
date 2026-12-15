import { Landmark } from "lucide-react";
import type { FeatureDescriptor } from "../shell/feature";

/**
 * Preview entries for the M1 pages, in dev builds only (F-02, Technical
 * Plan §6). F-31 moved Sites and Users into productionFeatures; F-39 moves
 * Tenants with a real page, keeping its id, path, capability and nav.
 */
export const previewFeatures: readonly FeatureDescriptor[] = [
  {
    id: "tenants",
    path: "/tenants",
    capability: "tenants.manage",
    nav: { label: "Tenants", icon: Landmark, group: "admin", order: 20 },
    load: () => import("./preview-pages").then((m) => ({ default: m.TenantsPreview })),
  },
];
