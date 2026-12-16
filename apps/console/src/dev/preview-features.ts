import type { FeatureDescriptor } from "../shell/feature";

/**
 * Preview entries for pages not yet built, in dev builds only (F-02,
 * Technical Plan §6). F-31 moved Sites and Users into productionFeatures and
 * F-39 moved Tenants, so the list is empty until a later page needs a preview.
 */
export const previewFeatures: readonly FeatureDescriptor[] = [];
