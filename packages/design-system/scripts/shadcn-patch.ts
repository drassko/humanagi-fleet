/**
 * Applies the hand fixes to shadcn's generated parts (F-01, R1). Each patch is
 * skipped when it is already applied, so the script can run after every
 * `shadcn add`. A patch that no longer applies fails with its name: the
 * upstream source changed and the fix needs a person.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(pkg, "scripts/shadcn-patches");
const patches = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith(".patch"))
      .sort()
  : [];

function git(args: string[]): boolean {
  try {
    execFileSync("git", args, { cwd: pkg, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

for (const patch of patches) {
  const path = join(dir, patch);
  if (git(["apply", "--reverse", "--check", path])) {
    console.log(`shadcn-patch: ${patch} already applied`);
    continue;
  }
  if (!git(["apply", path])) {
    console.error(`shadcn-patch: ${patch} does not apply; the generated source changed`);
    process.exit(1);
  }
  console.log(`shadcn-patch: applied ${patch}`);
}
