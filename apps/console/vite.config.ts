import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/** The fixed-name files for Keycloak's pages (F-04, plan item 35). */
const STABLE_CSS = "assets-stable/keycloak-theme.css";
const STABLE_INIT = "assets-stable/theme-init.js";
const themeInitFile = path.join(import.meta.dirname, "public", "theme-init.js");

/**
 * Keycloak's pages load the console's look from /assets-stable/ (§11): the
 * build emits the theme stylesheet and theme-init.js there under fixed names;
 * the dev server answers the same paths, so the dev Nginx proxy serves them too.
 */
function keycloakStableAssets(): Plugin {
  return {
    name: "humanagi:keycloak-stable-assets",
    configureServer(server) {
      server.middlewares.use(`/${STABLE_CSS}`, (_req, res, next) => {
        server
          .transformRequest("/src/keycloak-theme.css?direct")
          .then((result) => {
            if (result === null) return next();
            res.setHeader("Content-Type", "text/css; charset=utf-8");
            res.setHeader("Cache-Control", "no-cache");
            res.end(result.code);
          })
          .catch(next);
      });
      server.middlewares.use(`/${STABLE_INIT}`, (_req, res) => {
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        res.end(readFileSync(themeInitFile));
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: STABLE_INIT, source: readFileSync(themeInitFile) });
    },
    // The theme entry's CSS keeps its hashed name in /assets/ (the build may
    // share it with the console's); a copy goes to the fixed path.
    writeBundle(options, bundle) {
      const manifest = bundle[".vite/manifest.json"];
      if (manifest?.type !== "asset") this.error("keycloak-stable-assets needs build.manifest");
      const entries = JSON.parse(String(manifest.source)) as Record<string, { file?: string }>;
      const file = entries["src/keycloak-theme.css"]?.file;
      const asset = file === undefined ? undefined : bundle[file];
      if (asset?.type !== "asset") this.error("the Keycloak theme stylesheet was not built");
      const outDir = options.dir ?? "dist";
      mkdirSync(path.join(outDir, "assets-stable"), { recursive: true });
      writeFileSync(path.join(outDir, STABLE_CSS), asset.source);
    },
  };
}

// Inside the console-dev container the dev CA's certificate is mounted here;
// Vite then serves TLS 1.3 to Nginx (ADR-0030). Elsewhere it runs plain.
const tlsDir = "/etc/humanagi/tls";
const inContainer = existsSync(`${tlsDir}/tls.pem`) && existsSync(`${tlsDir}/tls.key`);

export default defineConfig({
  plugins: [react(), tailwindcss(), forbiddenModulesInBuild(), keycloakStableAssets()],
  build: {
    manifest: true,
    rollupOptions: {
      input: {
        index: path.join(import.meta.dirname, "index.html"),
        "keycloak-theme": path.join(import.meta.dirname, "src", "keycloak-theme.css"),
      },
    },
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
