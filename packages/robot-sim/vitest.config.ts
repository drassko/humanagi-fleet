import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The link tests run real gRPC streams over mutual TLS on loopback.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    globalSetup: ["src/test/certs.setup.ts"],
  },
});
