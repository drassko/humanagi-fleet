// Synthetic test data: not real tenants, sites, robots or captures (CLAUDE.md §5.2); the images are the committed camera samples.
/**
 * The "Latest capture" panel (F-12 §10) in both themes: the cards (an image,
 * "No POI", a file with its Download link), the upload line, the kit-changed
 * notice and the refusals in plain words; "All uploaded" and the empty state;
 * and a read that failed.
 */
import { personaById } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi, type Handler } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";
import { mediaOf, refusalText, uploadLine } from "./CapturePanel";
import { poiReasonText } from "./capture-api";
import { ALL_UPLOADED, BACKLOG, CAPTURES, NO_CAPTURES } from "./fixtures/synthetic/captures";

const viewer = () => {
  const p = personaById("viewer");
  if (p === undefined) throw new Error("viewer");
  return p.me;
};
const q01 = FLEET_ROBOTS.find((x) => x.name === "Q-01");
if (q01 === undefined) throw new Error("Q-01");
const BASE = `/v1/sites/${q01.siteId}/robots/${q01.id}`;

function routes(captures: Handler, uploads: Handler) {
  const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);
  return stubApi({
    "GET /v1/fleet": () => ({ body: { ...FLEET_RESPONSE, robots: [q01] } }),
    [`GET ${BASE}/state`]: () => ({
      body: {
        ...Object.fromEntries(Object.entries(q01 ?? {}).filter(([k]) => !FLEET_ONLY.has(k))),
        serverTime: SERVER_TIME,
        online: true,
        missionResult: null,
        errorMessage: null,
        pose: null,
        latestCommands: { stopRequest: null, endMission: null, reset: null },
      },
    }),
    [`GET ${BASE}/sensor-kit`]: () => ({ body: null }),
    [`GET ${BASE}/captures`]: captures,
    [`GET ${BASE}/uploads`]: uploads,
  });
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

describe("uploadLine and refusalText", () => {
  it("say what is still on the robot, and each reason in plain words", () => {
    expect(uploadLine(ALL_UPLOADED)).toBe("All uploaded");
    expect(uploadLine(BACKLOG)).toBe("2 files · 3.1 MB listed, not yet verified");
    expect(uploadLine({ ...BACKLOG, listedFiles: 1, listedBytes: 80_569 })).toBe(
      "1 file · 80.6 KB listed, not yet verified",
    );
    expect(refusalText("FILE_SHA256_CONFLICT")).toBe("Checksum doesn't match the manifest");
    expect(refusalText("SENSOR_NOT_ATTACHED")).toBe("Sensor not on the run's kit");
  });
});

describe("poiReasonText", () => {
  it("words every reason code", () => {
    expect(poiReasonText({ code: "no_poi_at_node", detail: { n: 6, v: 3 } })).toBe(
      "Node 6 has no POI in version 3",
    );
    expect(poiReasonText({ code: "name_repeated", detail: { label: "asset-01", v: 2 } })).toBe(
      "Two nodes in version 2 are named asset-01",
    );
    expect(poiReasonText({ code: "poi_unknown", detail: {} })).toBe(
      "No POI with this id at this site",
    );
    expect(poiReasonText({ code: "graph_mismatch", detail: {} })).toBe(
      "The robot's graph isn't this site's map",
    );
    expect(poiReasonText({ code: "no_poi_ref", detail: {} })).toBe("The robot gave no place");
    expect(poiReasonText({ code: "no_version", detail: {} })).toBe(
      "No map version at the capture's time",
    );
  });
});

describe("mediaOf", () => {
  it("shows an image when the stored Content-Type is an image, whatever the data kind", () => {
    const image = CAPTURES.items[0];
    if (image === undefined) throw new Error("no capture");
    expect(mediaOf(image).kind).toBe("image");
    expect(mediaOf({ ...image, contentType: "application/octet-stream" }).kind).toBe("file");
    expect(mediaOf({ ...image, dataKind: "file", contentType: "image/png" }).kind).toBe("image");
    expect(mediaOf({ ...image, fileUrl: null })).toMatchObject({ kind: "file" });
  });
});

for (const theme of ["dark", "light"] as const) {
  describe(`the latest capture panel (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows the captures, the backlog, the kit change and the refused files", async () => {
      routes(
        () => ({ body: CAPTURES }),
        () => ({ body: BACKLOG }),
      );
      renderApp({ path: `/fleet/${q01.id}`, me: viewer(), features: productionFeatures });
      // F-15b: a linked capture shows the POI's name, an unmatched one the robot's text and why.
      const portrait = page.getByRole("img", { name: "image at Pump P-101" });
      await expect.element(portrait).toBeVisible();
      await expect
        .poll(() => (portrait.element() as HTMLImageElement).naturalWidth)
        .toBeGreaterThan(0);
      await expect.element(page.getByRole("img", { name: "image at no POI" })).toBeVisible();
      await expect.element(page.getByRole("heading", { name: "No POI" })).toBeVisible();
      await expect.element(page.getByRole("heading", { name: "Pump P-101" })).toBeVisible();
      await expect.element(page.getByRole("heading", { name: "POI-1" })).toBeVisible();
      await expect.element(page.getByText("No node in version 4 is named POI-1")).toBeVisible();
      await expect.element(page.getByRole("link", { name: "Download" })).toBeVisible();
      await expect.element(page.getByText("2.4 MB")).toBeVisible();
      expect(page.getByText("Not analysed yet").elements()).toHaveLength(3);
      await expect
        .element(page.getByText("2 files · 3.1 MB listed, not yet verified"))
        .toBeVisible();
      await expect.element(page.getByText("Sensor kit changed during a run")).toBeVisible();
      // The refusals are behind a disclosure, opened from the keyboard.
      const summary = page.getByText("2 files refused");
      await expect.element(summary).toBeVisible();
      await expect.element(page.getByText("Checksum doesn't match the manifest")).not.toBeVisible();
      (summary.element() as HTMLElement).focus();
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByText("Checksum doesn't match the manifest")).toBeVisible();
      await expect.element(page.getByText("Sensor not on the run's kit")).toBeVisible();
      await expect.element(page.getByText(/^3 times · last \d\d:\d\d ·/)).toBeVisible();
      // Only this panel is empty now; the POIs panel keeps its empty state.
      expect(page.getByText("No captures yet.").elements()).toHaveLength(1);
    });

    it("says All uploaded, and keeps the empty state with no captures", async () => {
      routes(
        () => ({ body: NO_CAPTURES }),
        () => ({ body: ALL_UPLOADED }),
      );
      renderApp({ path: `/fleet/${q01.id}`, me: viewer(), features: productionFeatures });
      await expect.element(page.getByText("All uploaded")).toBeVisible();
      expect(page.getByText("No captures yet.").elements()).toHaveLength(2);
      expect(page.getByText(/files refused$/).elements()).toHaveLength(0);
      expect(page.getByText("Sensor kit changed during a run").elements()).toHaveLength(0);
    });

    it("says when the captures could not be loaded", async () => {
      routes(
        () => ({
          status: 500,
          body: { type: "urn:humanagi:problem:internal", title: "Internal", status: 500 },
        }),
        () => ({ body: ALL_UPLOADED }),
      );
      renderApp({ path: `/fleet/${q01.id}`, me: viewer(), features: productionFeatures });
      await expect.element(page.getByText("Captures could not be loaded.")).toBeVisible();
    });
  });
}
