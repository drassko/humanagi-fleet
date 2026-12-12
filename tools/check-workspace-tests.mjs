// Fails if a TypeScript workspace has no "test" script.
// `pnpm -r test` silently skips such packages, so an untested package would pass.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const missing = [];
let count = 0;
for (const group of ["apps", "services", "packages"]) {
  const dir = join(root, group);
  if (!existsSync(dir)) continue;
  for (const name of readdirSync(dir)) {
    const manifest = join(dir, name, "package.json");
    if (!existsSync(manifest)) continue;
    count += 1;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    if (!pkg.scripts?.test) missing.push(`${group}/${name}`);
  }
}
if (missing.length > 0) {
  console.error(`Workspaces without a "test" script: ${missing.join(", ")}`);
  process.exit(1);
}
console.log(`Workspace test scripts: all ${count} workspaces define "test".`);
