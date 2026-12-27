// Synthetic test data: not real files, hashes or sites (CLAUDE.md §5.2).
/**
 * The import dialog (F-13 plan P6, design §2 step 1 and §10): the browser's
 * checks, the request with the file's SHA-256, the signed upload, the
 * verification, and every outcome in plain words; both themes with axe.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { expectNoAxeViolations } from "../../test/axe";
import { stubApi, type Handler } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import {
  graphFile,
  IMPORT_ID,
  MAP_LIST,
  pcdFile,
  SITE_A,
  SITES,
  VERSION_2,
} from "./fixtures/synthetic/maps";
import { hashFile, HASH_SLICE_BYTES } from "./maps-api";

const admin = () => {
  const p = personaById("tenant-admin");
  if (p === undefined) throw new Error("persona");
  return p.me;
};

/** A stand-in for the browser's XMLHttpRequest: records the PUT and answers `status`. */
class FakeXhr {
  static sent: { method: string; url: string; headers: Record<string, string>; size: number }[] =
    [];
  static status = 200;
  upload: {
    onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  status = 0;
  private method = "";
  private url = "";
  private headers: Record<string, string> = {};
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: Blob) {
    FakeXhr.sent.push({
      method: this.method,
      url: this.url,
      headers: this.headers,
      size: body.size,
    });
    setTimeout(() => {
      this.upload.onprogress?.({ lengthComputable: true, loaded: body.size / 2, total: body.size });
      this.status = FakeXhr.status;
      this.onload?.();
    }, 10);
  }
}

const UPLOAD = {
  url: "/files/humanagi/t/x/incoming/i.pcd?sig",
  method: "PUT",
  headers: { "Content-Type": "application/octet-stream", "Content-Length": "60" },
};

function routes(
  answers: {
    create?: () => { status?: number; body: unknown };
    state?: unknown;
    zones?: unknown[];
    extra?: Record<string, Handler>;
  } = {},
) {
  return stubApi({
    ...answers.extra,
    "GET /v1/sites": () => ({ body: SITES }),
    [`GET /v1/sites/${SITE_A}/maps`]: () => ({ body: MAP_LIST }),
    [`GET /v1/sites/${SITE_A}/map-versions/2`]: () => ({ body: VERSION_2 }),
    [`POST /v1/sites/${SITE_A}/map-imports`]:
      answers.create ??
      (() => ({
        status: 201,
        body: { importId: IMPORT_ID, state: "awaiting_upload", upload: UPLOAD, warnings: [] },
      })),
    [`POST /v1/sites/${SITE_A}/map-imports/${IMPORT_ID}/uploaded`]: () => ({
      body: { importId: IMPORT_ID, state: "verifying" },
    }),
    [`GET /v1/sites/${SITE_A}/map-imports/${IMPORT_ID}`]: () => ({
      body: answers.state ?? {
        importId: IMPORT_ID,
        state: "committed",
        failureReason: null,
        failureDetail: null,
        versionNumber: 3,
      },
    }),
    [`DELETE /v1/sites/${SITE_A}/map-imports/${IMPORT_ID}`]: () => ({ status: 204 }),
    // F-15a: the re-map gate's counts of the current version (none here: nothing stays behind).
    [`GET /v1/sites/${SITE_A}/map-versions/2/zones`]: () => ({
      body: { items: answers.zones ?? [] },
    }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/notes`]: () => ({ body: { items: [] } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/pois`]: () => ({ body: { items: [] } }),
    [`GET /v1/sites/${SITE_A}/map-versions/2/graph`]: () => ({ body: { nodes: [], edges: [] } }),
  });
}

async function openAndChoose(pcd: File = pcdFile(), graph: File = graphFile()) {
  renderApp({ path: `/maps/${SITE_A}`, me: admin(), features: productionFeatures });
  await page.getByRole("button", { name: "Import map" }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Import a map at Plant North" }))
    .toBeVisible();
  await userEvent.upload(page.getByLabelText("Point cloud"), pcd);
  await userEvent.upload(page.getByLabelText("Pose graph"), graph);
}

beforeEach(() => {
  FakeXhr.sent = [];
  FakeXhr.status = 200;
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});

afterEach(() => {
  unmountApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the import dialog (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("hashes, requests, uploads with the signed link, reports the upload and shows the new version", async () => {
      const api = routes();
      const pcd = pcdFile(5);
      await openAndChoose(pcd);
      await expectNoAxeViolations();
      await page.getByRole("button", { name: "Import map" }).last().click();
      await expect.element(page.getByText("Map imported as version 3")).toBeVisible();
      const create = api.calls.find((c) => c.method === "POST" && c.path.endsWith("/map-imports"));
      const body = create?.body as { pcd: Record<string, unknown>; graph: Record<string, unknown> };
      const expected = bytesToHex(sha256(new Uint8Array(await pcd.arrayBuffer())));
      expect(body.pcd).toEqual({
        fileName: "plant-north.pcd",
        size: pcd.size,
        sha256: expected,
        points: 5,
      });
      expect(atob(body.graph["fileBase64"] as string)).toBe(JSON.stringify({ graph: [] }));
      expect(FakeXhr.sent).toEqual([
        {
          method: "PUT",
          url: UPLOAD.url,
          // Content-Length is the browser's to set.
          headers: { "Content-Type": "application/octet-stream" },
          size: pcd.size,
        },
      ]);
      expect(api.calls.some((c) => c.path.endsWith("/uploaded"))).toBe(true);
      await expectNoAxeViolations();
    });

    it("lists every refusal reason in plain words", async () => {
      routes({
        create: () => ({
          status: 422,
          body: {
            type: "urn:humanagi:problem:map-import-refused",
            status: 422,
            request_id: "req-9",
            reasons: [
              { code: "duplicate_node_id", detail: "Node id 4 appears twice.", nodes: [4] },
              {
                code: "map_on_other_site",
                detail: "The graph's map_id belongs to a map of another site.",
              },
            ],
          },
        }),
      });
      await openAndChoose();
      await page.getByRole("button", { name: "Import map" }).last().click();
      await expect
        .element(page.getByText("Two nodes in the graph have the same id.", { exact: false }))
        .toBeVisible();
      await expect
        .element(page.getByText("The graph's map belongs to another site."))
        .toBeVisible();
      await expect.element(page.getByText("req-9")).toBeVisible();
      expect(FakeXhr.sent).toEqual([]);
      await expectNoAxeViolations();
    });

    it("refuses a point cloud cut short before sending anything", async () => {
      const api = routes();
      await openAndChoose(pcdFile(4, "plant-north.pcd", 10));
      await page.getByRole("button", { name: "Import map" }).last().click();
      await expect
        .element(page.getByText("The file is not as long as its header says", { exact: false }))
        .toBeVisible();
      expect(api.calls.some((c) => c.method === "POST")).toBe(false);
      await expectNoAxeViolations();
    });
  });
}

describe("the import dialog's outcomes", () => {
  it("shows the worker's failure with its nodes", async () => {
    routes({
      state: {
        importId: IMPORT_ID,
        state: "failed",
        failureReason: "frame_mismatch",
        failureDetail: { nodes: [3, 4] },
        versionNumber: null,
      },
    });
    await openAndChoose();
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect
      .element(page.getByText("The graph's nodes don't lie on the point cloud", { exact: false }))
      .toBeVisible();
    await expect.element(page.getByText("Nodes 3, 4", { exact: false })).toBeVisible();
  });

  it("refuses a file that isn't a binary PCD", async () => {
    routes();
    await openAndChoose(new File(["VERSION 0.7\nDATA ascii\n"], "plant.pcd"));
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect
      .element(page.getByText("This is not a PCD v0.7 binary x y z file", { exact: false }))
      .toBeVisible();
  });

  it("cancels an import recorded but not uploaded when the upload fails and the dialog closes", async () => {
    FakeXhr.status = 403;
    const api = routes();
    await openAndChoose();
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect.element(page.getByText("could not be uploaded", { exact: false })).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    await vi.waitFor(() => expect(api.calls.some((c) => c.method === "DELETE")).toBe(true));
  });
});

describe("the re-map gate (F-15a §12)", () => {
  it("lists what stays behind, waits for the confirmation, and sends the confirmed counts", async () => {
    const zone = {
      id: "7a000000-0000-4000-8000-000000000001",
      kind: "no_go",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
      speedLimitMps: null,
      zMin: null,
      zMax: null,
      name: "Pump pit",
    };
    const api = routes({ zones: [zone] });
    await openAndChoose();
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect.element(page.getByText("This point cloud replaces the current map")).toBeVisible();
    await expect
      .element(page.getByText("1 zone, 0 docks, 0 notes and 0 POIs", { exact: false }))
      .toBeVisible();
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/map-imports"))).toBe(
      false,
    );
    await expectNoAxeViolations();
    await page.getByRole("checkbox", { name: "I understand what stays behind" }).click();
    await page.getByRole("button", { name: "Replace the map" }).click();
    await expect.element(page.getByText("Map imported as version 3")).toBeVisible();
    const sent = api.calls.find((c) => c.method === "POST" && c.path.endsWith("/map-imports"));
    expect((sent?.body as { remapConfirmed?: unknown }).remapConfirmed).toEqual({
      mapId: MAP_LIST.currentMapId,
      zones: 1,
      docks: 0,
      notes: 0,
      pois: 0,
    });
  });

  it("shows the gate when the current map's draft has saved edits, even with nothing drawn (F-15a §12)", async () => {
    const api = routes({
      extra: {
        [`GET /v1/sites/${SITE_A}/maps/${MAP_LIST.currentMapId}/draft`]: () => ({
          body: { mapId: MAP_LIST.currentMapId, state: "editing", revision: 4, isRollback: false },
        }),
      },
    });
    await openAndChoose();
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect.element(page.getByText("This point cloud replaces the current map")).toBeVisible();
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/map-imports"))).toBe(
      false,
    );
  });

  it("switches to Robot graph only on the current map's cloud and brings the graph back for review (F-15a §10)", async () => {
    const robot = "6b000000-0000-4000-8000-000000000003";
    let first = true;
    const api = routes({
      create: () => ({
        status: 422,
        body: {
          type: "urn:humanagi:problem:map-import-refused",
          status: 422,
          reasons: [{ code: "use_robot_review", detail: "Use a robot review." }],
        },
      }),
      extra: {
        [`GET /v1/sites/${SITE_A}/robots`]: () => ({
          body: { items: [{ id: robot, name: "Q-03" }], nextCursor: null },
        }),
        [`POST /v1/sites/${SITE_A}/robot-reviews`]: () => {
          if (!first) return { status: 201, body: { id: "7e000000-0000-4000-8000-000000000009" } };
          first = false;
          return {
            status: 422,
            body: {
              type: "urn:humanagi:problem:review-refused",
              status: 422,
              reasons: [{ code: "base_required", detail: "Choose a base." }],
            },
          };
        },
      },
    });
    await openAndChoose();
    await page.getByRole("button", { name: "Import map" }).last().click();
    await expect.element(page.getByText("This point cloud is the current map's")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Robot graph only" }))
      .toHaveAttribute("aria-pressed", "true");
    await expectNoAxeViolations();
    await page.getByRole("combobox", { name: "Robot" }).click();
    await page.getByRole("option", { name: "Q-03" }).click();
    await page.getByRole("button", { name: "Review the robot's changes" }).click();
    await expect.element(page.getByText("The file has no platform stamp")).toBeVisible();
    await page.getByRole("button", { name: "Review the robot's changes" }).click();
    await expect
      .poll(() => api.calls.filter((c) => c.path.endsWith("/robot-reviews")).length)
      .toBe(2);
    const bodies = api.calls
      .filter((c) => c.path.endsWith("/robot-reviews"))
      .map((c) => c.body as { robotId: string; baseVersion?: number; graph: { fileName: string } });
    expect(bodies[0]).toMatchObject({ robotId: robot, graph: { fileName: "plant-north.json" } });
    expect(bodies[0]?.baseVersion).toBeUndefined();
    expect(bodies[1]).toMatchObject({ robotId: robot, baseVersion: 2 });
  });
});

describe("hashFile", () => {
  it("hashes in 8 MiB slices to the same digest as one pass", async () => {
    const bytes = new Uint8Array(HASH_SLICE_BYTES + 1234).map((_, i) => i % 251);
    const shares: number[] = [];
    const hex = await hashFile(new Blob([bytes]), (s) => shares.push(s));
    expect(hex).toBe(bytesToHex(sha256(bytes)));
    expect(shares).toEqual([HASH_SLICE_BYTES / bytes.length, 1]);
  });
});
