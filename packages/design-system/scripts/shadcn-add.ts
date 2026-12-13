/**
 * Runs `shadcn add <parts> --yes --silent` without letting the CLI change the
 * dependency files (F-01, ADR-0025). The CLI runs `pnpm add` for each part's
 * npm dependencies; pnpm's strict catalog mode does not block a new package (it
 * adds it to the catalog with a caret range and rewrites pnpm-workspace.yaml).
 * So this wrapper snapshots pnpm-workspace.yaml, pnpm-lock.yaml and the
 * package's package.json, restores them afterwards, re-syncs node_modules, and
 * reports every dependency the CLI wanted, for a person to decide. Parts already
 * in src/components/ui are snapshotted and written back after the CLI runs with
 * --overwrite (it would otherwise stop at an "overwrite?" prompt for a shared
 * dependency such as button), so existing parts and their fixes are never replaced.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(pkg, "../..");
const guarded = [
  join(root, "pnpm-workspace.yaml"),
  join(root, "pnpm-lock.yaml"),
  join(pkg, "package.json"),
];

const parts = process.argv.slice(2);
if (parts.length === 0) {
  console.error("usage: pnpm --filter @humanagi/design-system shadcn:add <part…>");
  process.exit(2);
}

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const depNames = (m: Manifest) => new Set(Object.keys({ ...m.dependencies, ...m.devDependencies }));

const uiDir = join(pkg, "src/components/ui");
const existingParts = readdirSync(uiDir).map((f) => join(uiDir, f));
const snapshot = new Map([...guarded, ...existingParts].map((f) => [f, readFileSync(f)]));
const before = depNames(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as Manifest);
let failed = false;
try {
  execFileSync("npx", ["shadcn", "add", ...parts, "--yes", "--overwrite", "--silent"], {
    cwd: pkg,
    // No stdin: an unexpected prompt fails at once instead of waiting forever.
    stdio: ["ignore", "inherit", "inherit"],
  });
} catch {
  failed = true;
} finally {
  const after = depNames(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as Manifest);
  const wanted = [...after].filter((d) => !before.has(d));
  for (const [file, content] of snapshot) writeFileSync(file, content);
  execFileSync("pnpm", ["install", "--frozen-lockfile"], { cwd: root, stdio: "inherit" });
  for (const dep of wanted) {
    console.log(
      `shadcn-add: the CLI wanted dependency "${dep}"; not added (add it to the catalog by hand if needed)`,
    );
  }
}
process.exit(failed ? 1 : 0);
