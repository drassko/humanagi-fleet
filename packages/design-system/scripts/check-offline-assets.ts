/**
 * Air-gapped installs cannot reach Google Fonts or a CDN (CLAUDE.md §20.2). Scans
 * the built Storybook preview's assets, not the manager's own bundle, for fonts,
 * stylesheets or icons loaded from http(s) origins, and checks that the Roboto
 * and Roboto Mono woff2 files are bundled (F-01, file 30). F-02 runs the same
 * check on the console's files copied out of the Nginx image, and also scans the
 * root's own .html, .js and .css files (index.html, theme-init.js) for remote
 * resource references: <link href>, <script src>, <img src>, <source src>,
 * @import and url(). Never <a href>: Storybook's iframe.html links to its docs.
 *
 * Usage: tsx scripts/check-offline-assets.ts <storybook-static | console files>
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

// One alternation, so an `@import url(https:…)` is reported once, not by both forms.
const CSS_REMOTE = /(?:@import\s+(?:url\()?\s*["']?|url\(\s*["']?)https?:/g;
const JS_REMOTE = /https?:\/\/[^"'\s]+\.(woff2?|ttf|otf|css|svg)/g;
// Resource-loading elements only; the attribute may follow others in the tag.
const HTML_REMOTE =
  /<(?:link|script|img|source)\b[^>]*?\s(?:href|src)\s*=\s*["']?\s*https?:[^"'\s>]*/gi;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** Returns the problems found in a built Storybook folder; empty means offline-safe. */
export function checkOfflineAssets(root: string): string[] {
  const assets = join(root, "assets");
  if (!existsSync(assets)) return [`${assets} does not exist; run build-storybook first`];
  const files = walk(assets).filter((file) => {
    const rel = relative(assets, file);
    return !basename(file).startsWith("manager") && !rel.startsWith("sb-manager");
  });
  const problems: string[] = [];
  for (const file of files) {
    const rel = relative(root, file);
    if (file.endsWith(".css")) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(CSS_REMOTE))
        problems.push(`${rel}: remote CSS ${match[0]}`);
    } else if (file.endsWith(".js")) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(JS_REMOTE))
        problems.push(`${rel}: remote asset ${match[0]}`);
    }
  }
  for (const name of readdirSync(root)) {
    const file = join(root, name);
    if (!statSync(file).isFile()) continue;
    const text = readFileSync(file, "utf8");
    if (name.endsWith(".html")) {
      for (const match of text.matchAll(HTML_REMOTE)) problems.push(`${name}: remote ${match[0]}`);
      for (const match of text.matchAll(CSS_REMOTE))
        problems.push(`${name}: remote CSS ${match[0]}`);
    } else if (name.endsWith(".css")) {
      for (const match of text.matchAll(CSS_REMOTE))
        problems.push(`${name}: remote CSS ${match[0]}`);
    } else if (name.endsWith(".js")) {
      for (const match of text.matchAll(JS_REMOTE))
        problems.push(`${name}: remote asset ${match[0]}`);
    }
  }
  const fonts = files.map((file) => basename(file)).filter((name) => name.endsWith(".woff2"));
  if (!fonts.some((name) => name.startsWith("roboto-") && !name.startsWith("roboto-mono-")))
    problems.push("no Roboto woff2 file in the build");
  if (!fonts.some((name) => name.startsWith("roboto-mono-")))
    problems.push("no Roboto Mono woff2 file in the build");
  return problems;
}

if (process.argv[1]?.endsWith("check-offline-assets.ts")) {
  const root = process.argv[2] ?? "storybook-static";
  const problems = checkOfflineAssets(root);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-offline-assets: ${problem}`);
    process.exit(1);
  }
  console.log(`check-offline-assets: ${root} loads no remote fonts, stylesheets or icons`);
}
