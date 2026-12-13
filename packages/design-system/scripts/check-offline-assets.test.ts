import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkOfflineAssets } from "./check-offline-assets.js";

let root = "";
function build(files: Record<string, string>) {
  root = mkdtempSync(join(tmpdir(), "offline-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const FONTS = { "assets/roboto-latin-400.woff2": "", "assets/roboto-mono-latin-400.woff2": "" };
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("checkOfflineAssets", () => {
  it("passes a build with local fonts only", () => {
    expect(
      checkOfflineAssets(build({ ...FONTS, "assets/a.css": "src: url(./roboto.woff2)" })),
    ).toEqual([]);
  });

  it("reports remote stylesheets, fonts and imports", () => {
    const problems = checkOfflineAssets(
      build({
        ...FONTS,
        "assets/a.css": "@import url('https://fonts.googleapis.com/css2?family=Roboto');",
        "assets/b.js": 'load("https://cdn.example.test/icons.svg")',
      }),
    );
    expect(problems).toHaveLength(2);
  });

  it("ignores the manager's own bundle", () => {
    expect(
      checkOfflineAssets(
        build({ ...FONTS, "assets/manager-x.js": '"https://cdn.example.test/a.css"' }),
      ),
    ).toEqual([]);
  });

  it("requires both Roboto families", () => {
    expect(checkOfflineAssets(build({ "assets/roboto-mono-latin-400.woff2": "" }))).toEqual([
      "no Roboto woff2 file in the build",
    ]);
  });
});
