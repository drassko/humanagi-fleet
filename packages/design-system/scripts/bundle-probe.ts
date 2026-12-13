/**
 * Builds scripts/bundle-probe-entry.tsx, which renders every export once, and prints
 * the gzip size of its JavaScript and CSS: the design system's share of the
 * console bundle, for F-02's bundle budget (NFR-01; F-01, file 31).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = mkdtempSync(join(tmpdir(), "bundle-probe-"));
try {
  await build({
    root: pkg,
    logLevel: "warn",
    plugins: [react(), tailwindcss()],
    build: {
      outDir: out,
      emptyOutDir: true,
      rollupOptions: { input: join(pkg, "scripts/bundle-probe-entry.tsx") },
    },
  });
  const assets = join(out, "assets");
  const size = (ext: string) =>
    readdirSync(assets)
      .filter((file) => file.endsWith(ext))
      .reduce(
        (sum, file) => {
          const bytes = readFileSync(join(assets, file));
          return { raw: sum.raw + bytes.length, gzip: sum.gzip + gzipSync(bytes).length };
        },
        { raw: 0, gzip: 0 },
      );
  const kb = (n: number) => `${(n / 1024).toFixed(1)} KiB`;
  for (const [label, ext] of [
    ["JavaScript", ".js"],
    ["CSS", ".css"],
  ] as const) {
    const { raw, gzip } = size(ext);
    console.log(`bundle-probe: ${label} ${kb(raw)} (${kb(gzip)} gzip)`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}
