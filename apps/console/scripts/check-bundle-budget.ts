/**
 * The console's bundle budget (F-02, Goal 7; NFR-01). Reads Vite's manifest
 * from a production build and checks, as gzip at level 6 (what Nginx serves)
 * and raw:
 *   - first-load JavaScript: the entry chunk and everything it imports
 *     statically, each shared chunk counted once;
 *   - first-load CSS: the CSS of those chunks;
 *   - every lazily loaded chunk with the chunks it imports statically that are
 *     not in the first load, each counted once (F-14a: a library the build
 *     splits into a chunk of its own, such as deck.gl, is measured with the
 *     chunk that loads it), less what the chunks that import it lazily have
 *     already loaded; its CSS against the CSS limit; against the route limit
 *     or its named override.
 * Font files are excluded. Limits are in bundle-budget.json.
 *
 * Usage: tsx scripts/check-bundle-budget.ts [dist]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

export interface Limit {
  gzipKiB: number;
  rawKiB: number;
}

export interface Budget {
  firstLoadJs: Limit;
  routeChunk: Limit;
  firstLoadCss: Limit;
  /** Keyed by Vite manifest key: the source path of the lazily imported module. */
  overrides: Record<string, Limit & { reason: string }>;
}

export interface ManifestChunk {
  file: string;
  src?: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
  css?: string[];
}

export type Manifest = Record<string, ManifestChunk>;

export interface Size {
  raw: number;
  gzip: number;
}

export interface Measurement {
  name: string;
  files: string[];
  size: Size;
  limit: Limit;
  over: boolean;
}

const KIB = 1024;
const FONT = /\.woff2?$/;

/** Raw and gzip (level 6) sizes of the given bytes. */
export function sizeOfBytes(bytes: Uint8Array): Size {
  return { raw: bytes.byteLength, gzip: gzipSync(bytes, { level: 6 }).byteLength };
}

function sum(files: readonly string[], sizeOf: (file: string) => Size): Size {
  return files.reduce(
    (total, file) => {
      const size = sizeOf(file);
      return { raw: total.raw + size.raw, gzip: total.gzip + size.gzip };
    },
    { raw: 0, gzip: 0 },
  );
}

function measure(name: string, files: string[], limit: Limit, sizeOf: (file: string) => Size) {
  const size = sum(files, sizeOf);
  const over = size.gzip > limit.gzipKiB * KIB || size.raw > limit.rawKiB * KIB;
  return { name, files, size, limit, over };
}

/** Problems in the budget file itself: an override without a reason, or for no chunk. */
export function budgetProblems(budget: Budget, manifest: Manifest): string[] {
  const problems: string[] = [];
  for (const [key, override] of Object.entries(budget.overrides)) {
    if (typeof override.reason !== "string" || override.reason.trim() === "")
      problems.push(`override "${key}" has no reason`);
    if (manifest[key]?.isDynamicEntry !== true)
      problems.push(`override "${key}" matches no lazily loaded chunk`);
  }
  return problems;
}

/** Every measurement the budget checks, first load first. */
export function measureBuild(
  manifest: Manifest,
  budget: Budget,
  sizeOf: (file: string) => Size,
): Measurement[] {
  // The page entry (index.html). Other entries, such as the stylesheet Keycloak's
  // pages load from /assets-stable/ (F-04), are not part of the console's first load.
  const entries = Object.entries(manifest).filter(
    ([key, chunk]) => chunk.isEntry === true && key.endsWith(".html"),
  );
  if (entries.length !== 1) throw new Error(`expected one page entry, found ${entries.length}`);
  const [entryKey] = entries[0] as [string, ManifestChunk];

  // Static imports from a chunk; a chunk shared by several imports counts once.
  const staticClosure = (from: string, skip: ReadonlySet<string>): Set<string> => {
    const seen = new Set<string>();
    const visit = (key: string) => {
      if (seen.has(key) || skip.has(key)) return;
      const chunk = manifest[key];
      if (chunk === undefined) throw new Error(`manifest has no chunk "${key}"`);
      seen.add(key);
      for (const next of chunk.imports ?? []) visit(next);
    };
    visit(from);
    return seen;
  };
  const seen = staticClosure(entryKey, new Set());

  const firstLoad = [...seen].map((key) => manifest[key] as ManifestChunk);
  const jsFiles = firstLoad.map((chunk) => chunk.file).filter((file) => !FONT.test(file));
  const cssFiles = [...new Set(firstLoad.flatMap((chunk) => chunk.css ?? []))];

  const results = [
    measure("first-load JavaScript", jsFiles, budget.firstLoadJs, sizeOf),
    measure("first-load CSS", cssFiles, budget.firstLoadCss, sizeOf),
  ];
  // What is already loaded when a lazy chunk is asked for: the first load, and
  // what every chunk that imports it lazily has loaded with itself (a library
  // that loads part of itself with import(), as luma.gl does its GPU adapters).
  const loadedBefore = (key: string): Set<string> => {
    const importers = Object.keys(manifest).filter((k) =>
      (manifest[k]?.dynamicImports ?? []).includes(key),
    );
    const closures = importers.map((k) => staticClosure(k, seen));
    const shared = closures.reduce<Set<string> | null>(
      (common, c) => (common === null ? c : new Set([...common].filter((k) => c.has(k)))),
      null,
    );
    return new Set([...seen, ...(shared ?? [])]);
  };
  for (const [key, chunk] of Object.entries(manifest)) {
    if (chunk.isDynamicEntry !== true) continue;
    const limit = budget.overrides[key] ?? budget.routeChunk;
    const files = [...staticClosure(key, loadedBefore(key))]
      .map((k) => (manifest[k] as ManifestChunk).file)
      .filter((file) => !FONT.test(file));
    results.push(measure(`route chunk ${key}`, files, limit, sizeOf));
    const css = (chunk.css ?? []).filter((file) => !cssFiles.includes(file));
    if (css.length > 0) results.push(measure(`route CSS ${key}`, css, budget.firstLoadCss, sizeOf));
  }
  return results;
}

const kib = (bytes: number) => `${(bytes / KIB).toFixed(1)} KiB`;

/** A table of every measurement, with both sizes and both limits. */
export function formatReport(results: readonly Measurement[]): string {
  const lines = results.map(
    (r) =>
      `${r.over ? "OVER" : "ok  "}  ${r.name}: ${kib(r.size.gzip)} gzip (limit ${String(r.limit.gzipKiB)} KiB), ` +
      `${kib(r.size.raw)} raw (limit ${String(r.limit.rawKiB)} KiB)\n        ${r.files.join(", ") || "(none)"}`,
  );
  return lines.join("\n");
}

if (process.argv[1]?.endsWith("check-bundle-budget.ts")) {
  const here = path.join(import.meta.dirname, "..");
  const dist = path.resolve(here, process.argv[2] ?? "dist");
  const manifest = JSON.parse(
    readFileSync(path.join(dist, ".vite", "manifest.json"), "utf8"),
  ) as Manifest;
  const budget = JSON.parse(readFileSync(path.join(here, "bundle-budget.json"), "utf8")) as Budget;
  const problems = budgetProblems(budget, manifest);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`check-bundle-budget: ${problem}`);
    process.exit(1);
  }
  const results = measureBuild(manifest, budget, (file) =>
    sizeOfBytes(readFileSync(path.join(dist, file))),
  );
  console.log(formatReport(results));
  if (results.some((r) => r.over)) {
    console.error("check-bundle-budget: over budget.");
    process.exit(1);
  }
  console.log("check-bundle-budget: within budget.");
}
