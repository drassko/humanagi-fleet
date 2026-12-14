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

  it("reports a remote stylesheet linked from index.html", () => {
    const problems = checkOfflineAssets(
      build({
        ...FONTS,
        "index.html":
          '<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto"></head></html>',
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^index\.html: remote <link/);
  });

  it("reports remote scripts and inline url() in root files", () => {
    const problems = checkOfflineAssets(
      build({
        ...FONTS,
        "index.html":
          '<script type="module" src="https://cdn.example.test/a.js"></script><style>@import url(https://cdn.example.test/b.css)</style>',
        "theme-init.js": 'load("https://cdn.example.test/icons.svg")',
      }),
    );
    expect(problems).toHaveLength(3);
  });

  it("allows links to other origins in index.html", () => {
    expect(
      checkOfflineAssets(
        build({ ...FONTS, "index.html": '<a href="https://storybook.js.org/docs">Docs</a>' }),
      ),
    ).toEqual([]);
  });

  it("requires both Roboto families", () => {
    expect(checkOfflineAssets(build({ "assets/roboto-mono-latin-400.woff2": "" }))).toEqual([
      "no Roboto woff2 file in the build",
    ]);
  });
});
