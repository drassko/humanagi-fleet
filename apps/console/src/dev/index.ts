/**
 * Dev-only code (F-02, Technical Plan §6). main.tsx imports this only inside
 * an `import.meta.env.DEV` branch, and the build guard fails a production
 * build that contains any of it. Since F-04 a dev build signs in with
 * Keycloak like production; only the preview pages remain here.
 */
import type { DevModule } from "../shell/dev-hooks";
import { previewFeatures } from "./preview-features";

export const devModule: DevModule = { previewFeatures };
export { previewFeatures };
