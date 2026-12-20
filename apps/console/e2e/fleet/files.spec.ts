// Synthetic test data (CLAUDE.md §5.2): a robot, kit and run registered for the stack run's synthetic tenant; the image is a committed camera sample.
/**
 * Signed file links through Nginx (F-12 §9; Goal 9): a link from the captures
 * read returns the stored object with the files headers; the same path without
 * its signature, with its date moved back past the 5-minute lifetime, or with
 * another method, fails. Object storage checks the signature; Nginx forwards
 * GET and HEAD only.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ingestClient, ManifestBuilder, sendFile } from "@humanagi/robot-sim";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, test } from "../support/me";
import {
  INGEST_TARGET,
  registerRobots,
  robotFiles,
  tenantContext,
  untilIngestAccepts,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const IMAGE = readFileSync(
  join(REPO_ROOT, "docs/inputs/sensors/visual-samples/samples/visual-landscape.jpg"),
);

test("a signed link returns the object with the files headers; unsigned, expired and writing requests fail", async ({
  page,
}) => {
  const [r] = registerRobots(2, "FILES", { kits: true });
  if (r === undefined) throw new Error("no robot registered");
  await untilIngestAccepts(r);
  // One capture, uploaded as a robot does.
  const client = ingestClient(INGEST_TARGET, robotFiles(r));
  try {
    const runId = randomUUID();
    const builder = new ManifestBuilder(runId);
    builder.addFile({
      file_id: "capture-1",
      slot: "visual",
      output: "image",
      poi: "POI-1",
      task: null,
      captured_at: new Date().toISOString(),
      pose: null,
      size: IMAGE.length,
      sha256: createHash("sha256").update(IMAGE).digest("hex"),
      metadata: {},
    });
    const m = builder.pending();
    if (!m) throw new Error("no manifest");
    const send = (fileId: string, data: Uint8Array) =>
      sendFile(client, { runId, fileId, data, startIndex: 0, chunkBytes: 64 * 1024 });
    expect(await send(m.fileId, m.bytes)).toEqual({ kind: "verified" });
    expect(await send("capture-1", IMAGE)).toEqual({ kind: "verified" });
  } finally {
    client.close();
  }

  await page.goto("/fleet");
  const context = await tenantContext(page);
  const link = await page.evaluate(
    async ({ context, url }) => {
      const response = await fetch(url, { headers: { "X-HF-Context": context } });
      const body = (await response.json()) as { items: { fileUrl: string | null }[] };
      return body.items[0]?.fileUrl ?? null;
    },
    { context, url: `/v1/sites/${r.siteId}/robots/${r.robotId}/captures?limit=1` },
  );
  expect(link).toMatch(
    /^\/files\/humanagi\/t\/[0-9a-f-]{36}\/robots\/.+\?X-Amz-Algorithm=AWS4-HMAC-SHA256&/,
  );
  if (link === null) return;

  const signed = await page.request.get(link);
  expect(signed.status()).toBe(200);
  expect(Buffer.from(await signed.body()).equals(IMAGE)).toBe(true);
  const headers = signed.headers();
  expect(headers["content-type"]).toBe("image/jpeg");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
  expect(headers["cache-control"]).toBe("private, max-age=300");

  // No signature: refused by object storage.
  expect((await page.request.get(link.split("?")[0] ?? link)).status()).toBe(403);
  // Signed 10 minutes earlier, so its 5-minute lifetime has passed: refused.
  const url = new URL(link, "https://console.example");
  const date = url.searchParams.get("X-Amz-Date") ?? "";
  const earlier = new Date(
    Date.UTC(
      Number(date.slice(0, 4)),
      Number(date.slice(4, 6)) - 1,
      Number(date.slice(6, 8)),
      Number(date.slice(9, 11)),
      Number(date.slice(11, 13)) - 10,
      Number(date.slice(13, 15)),
    ),
  )
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  url.searchParams.set("X-Amz-Date", earlier);
  expect((await page.request.get(`${url.pathname}${url.search}`)).status()).toBe(403);
  // Writing methods never reach object storage.
  expect((await page.request.put(link, { data: "x" })).status()).toBe(403);
  expect((await page.request.delete(link)).status()).toBe(403);
});
