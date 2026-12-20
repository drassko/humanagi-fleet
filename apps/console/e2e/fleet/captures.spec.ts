// Synthetic test data (CLAUDE.md §5.2): robots, kits and runs registered for the stack run's synthetic tenant; the two images are the committed camera samples (docs/inputs/sensors/visual-samples).
/**
 * Captures on the robot page against the real ingest (F-12 §10; Goals 6 and
 * 8): a robot on the host uploads a run with the two real JPEGs, file by file;
 * the upload line counts down to "All uploaded"; each image appears within
 * 5 s of VERIFIED (robot.captures.changed); a file whose bytes differ from its
 * manifest entry is refused, listed with its reason, and clears when the robot
 * declares it lost and finishes the run (§4.6). Axe in both themes.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { ingestClient, ManifestBuilder, sendFile } from "@humanagi/robot-sim";
import type { FileEntry } from "@humanagi/shared/manifest";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test, THEMES } from "../support/me";
import {
  INGEST_TARGET,
  registerRobots,
  robotFiles,
  untilIngestAccepts,
  type Registered,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });
test.describe.configure({ mode: "serial" });

const SAMPLES = join(REPO_ROOT, "docs/inputs/sensors/visual-samples/samples");
const LANDSCAPE = readFileSync(join(SAMPLES, "visual-landscape.jpg"));
const PORTRAIT = readFileSync(join(SAMPLES, "visual-portrait.jpg"));

let robots: Registered[] = [];

test.beforeAll(async () => {
  // With --kits every robot but the last holds a kit; the first uploads.
  robots = registerRobots(2, "CAPT", { kits: true });
  const [first] = robots;
  if (first !== undefined) await untilIngestAccepts(first);
});

function uploader(r: Registered) {
  const client = ingestClient(INGEST_TARGET, robotFiles(r));
  const runId = randomUUID();
  const builder = new ManifestBuilder(runId);
  const send = (fileId: string, data: Uint8Array) =>
    sendFile(client, { runId, fileId, data, startIndex: 0, chunkBytes: 64 * 1024 });
  return {
    runId,
    builder,
    send,
    /** Sends the newest manifest; it must be accepted. */
    async manifest(): Promise<void> {
      const m = builder.pending();
      if (!m) throw new Error("no manifest");
      expect(await send(m.fileId, m.bytes)).toEqual({ kind: "verified" });
      builder.markAccepted(m);
    },
    close: () => client.close(),
  };
}

function entry(fileId: string, data: Buffer, poi: string): Omit<FileEntry, "kind"> {
  return {
    file_id: fileId,
    slot: "visual",
    output: "image",
    poi,
    task: null,
    captured_at: new Date().toISOString(),
    pose: null,
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
    metadata: {},
  };
}

async function openRobot(page: Page, name: string): Promise<void> {
  await page.goto("/fleet");
  await page.getByRole("link", { name: new RegExp(name) }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
}

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

test("a run's two images arrive on the robot page as they verify, and the upload line counts down", async ({
  page,
}) => {
  const [r] = robots;
  if (r === undefined) throw new Error("no robot registered");
  const up = uploader(r);
  try {
    await openRobot(page, r.name);
    up.builder.addFile(entry("capture-1", LANDSCAPE, "POI-1"));
    up.builder.addFile(entry("capture-2", PORTRAIT, "POI-2"));
    await up.manifest();
    await expect(page.getByText("2 files · 306.6 KB listed, not yet verified")).toBeVisible();

    expect(await up.send("capture-1", LANDSCAPE)).toEqual({ kind: "verified" });
    const verifiedAt = Date.now();
    const first = page.getByRole("img", { name: "image at POI-1" });
    await expect(first).toBeVisible({ timeout: 5_000 });
    expect(Date.now() - verifiedAt).toBeLessThan(5_000);
    await expect(page.getByText("1 file · 226.0 KB listed, not yet verified")).toBeVisible();
    // The image is the stored file, through a signed link.
    await expect
      .poll(() => first.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    expect(await first.getAttribute("src")).toMatch(
      /^\/files\/humanagi\/t\/[0-9a-f-]{36}\/robots\//,
    );

    expect(await up.send("capture-2", PORTRAIT)).toEqual({ kind: "verified" });
    await expect(page.getByRole("img", { name: "image at POI-2" })).toBeVisible({ timeout: 5_000 });
    await expect(page.getByText("All uploaded")).toBeVisible();
  } finally {
    up.close();
  }
});

test("a refused file appears with its reason, and clears when the robot declares it lost", async ({
  page,
}) => {
  const [r] = robots;
  if (r === undefined) throw new Error("no robot registered");
  const up = uploader(r);
  try {
    await openRobot(page, r.name);
    up.builder.addFile(entry("capture-9", LANDSCAPE, "POI-9"));
    await up.manifest();
    // Other bytes of the same size: they differ from the manifest entry (§4.6 row 3).
    const other = Buffer.from(LANDSCAPE);
    other[100] = (other[100] ?? 0) ^ 0xff;
    expect(await up.send("capture-9", other)).toMatchObject({ kind: "rejected" });
    const summary = page.getByText("1 file refused");
    await expect(summary).toBeVisible({ timeout: 5_000 });
    await summary.click();
    await expect(page.getByText("Checksum doesn't match the manifest")).toBeVisible();

    // The robot declares the file lost and finishes the run: the run ends and its refusals clear.
    up.builder.addLost("capture-9", "Differs from its entry (synthetic)");
    up.builder.finish();
    await up.manifest();
    await expect(page.getByText(/files? refused$/)).toHaveCount(0, { timeout: 5_000 });
  } finally {
    up.close();
  }
});

for (const theme of THEMES) {
  test(`the panel passes axe (${theme})`, async ({ page }) => {
    const [r] = robots;
    if (r === undefined) throw new Error("no robot registered");
    await openRobot(page, r.name);
    try {
      await useTheme(page, theme === "light" ? "Light" : "Dark");
      await expect(page.getByRole("img", { name: "image at POI-1" })).toBeVisible();
      await expectAccessible(page);
    } finally {
      if (theme === "light") await useTheme(page, "Dark");
    }
  });
}
