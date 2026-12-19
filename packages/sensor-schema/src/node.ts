/** Node-only helpers (F-11, Technical Plan §5.1): the shipped descriptor directory. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The package's own `descriptors/`, wherever the package is installed. */
export const LAUNCH_DESCRIPTORS_DIR = fileURLToPath(new URL("../descriptors/", import.meta.url));

/** Reads every `*.yaml` and `*.json` file of `dir`, sorted by name. */
export async function loadDescriptorDir(dir: string): Promise<{ file: string; text: string }[]> {
  const names = (await readdir(dir)).filter((n) => /\.(ya?ml|json)$/.test(n)).sort();
  return Promise.all(
    names.map(async (file) => ({ file, text: await readFile(join(dir, file), "utf8") })),
  );
}
