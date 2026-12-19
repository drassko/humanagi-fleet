import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The server tests run real gRPC streams over mutual TLS on loopback.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ["test/setup/certs.ts"],
  },
});
