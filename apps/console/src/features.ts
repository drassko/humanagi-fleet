import type { FeatureDescriptor } from "./shell/feature";

/**
 * The features registered in production builds (the registration gate, F-02).
 * Empty in F-02: F-31 adds Sites and Users here, and F-39 adds Tenants, each by
 * moving its preview descriptor from src/dev/preview-features.ts with a real page.
 */
export const productionFeatures: readonly FeatureDescriptor[] = [];
