/**
 * The one seam between production code and dev-only code (F-02, Technical
 * Plan §6; F-04 §10). `src/dev/` imports from here, never the reverse, so no
 * production module imports `src/dev/` and the build guard in vite.config.ts
 * holds. Since F-04 the console signs in with Keycloak in every build; the
 * seam carries only the preview-feature pages.
 */
import type { FeatureDescriptor } from "./feature";

export interface DevModule {
  /** Feature pages shown only in a dev build (later items move them to production). */
  previewFeatures: readonly FeatureDescriptor[];
}
