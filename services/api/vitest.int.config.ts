import { defineConfig } from "vitest/config";

// Database and integration tests (`pnpm test:db`), run by the api-test container on
// the internal network: test/db, and from F-04 the Keycloak, provisioning and
// sign-in tests. The files share one database and one realm, so they run one at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.int.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
