import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const devDir = path.join(import.meta.dirname, "src", "dev") + path.sep;
/** The shared synthetic personas (F-04): tests only, never shipped. */
const fixturesDir =
  path.join(import.meta.dirname, "..", "..", "packages", "shared", "src", "access", "fixtures") +
  path.sep;

/**
 * Fails a production build that contains dev-only code, the synthetic
 * personas or TypeBox (F-02,
 * Technical Plan §1 and §6): dev code enters only through an
 * `import.meta.env.DEV` branch, and TypeBox's first check probes `new Function`,
 * which the console's Content Security Policy reports.
 */
function forbiddenModulesInBuild(): Plugin {
  return {
    name: "humanagi:forbidden-modules-in-build",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const id of chunk.moduleIds) {
          if (
            id.startsWith(devDir) ||
            id.startsWith(fixturesDir) ||
            /[\\/]node_modules[\\/](\.pnpm[\\/])?typebox/.test(id)
          ) {
            this.error(`Not allowed in a production build: ${id}`);
          }
        }
      }
    },
  };
}

// Inside the console-dev container the dev CA's certificate is mounted here;
// Vite then serves TLS 1.3 to Nginx (ADR-0030). Elsewhere it runs plain.
const tlsDir = "/etc/humanagi/tls";
const inContainer = existsSync(`${tlsDir}/tls.pem`) && existsSync(`${tlsDir}/tls.key`);

export default defineConfig({
  plugins: [react(), tailwindcss(), forbiddenModulesInBuild()],
  build: {
    manifest: true,
    // No data: URLs: font-src 'self' would block an inlined font.
    assetsInlineLimit: 0,
  },
  preview: { port: 4173, strictPort: true },
  server: {
    host: "0.0.0.0",
    port: 5443,
    strictPort: true,
    allowedHosts: ["localhost", "console-dev"],
    ...(inContainer
      ? {
          https: {
            cert: readFileSync(`${tlsDir}/tls.pem`),
            key: readFileSync(`${tlsDir}/tls.key`),
            minVersion: "TLSv1.3" as const,
          },
          hmr: { protocol: "wss", clientPort: Number(process.env["HTTPS_PORT"]) },
        }
      : {}),
  },
});
