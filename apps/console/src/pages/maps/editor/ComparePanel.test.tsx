// Synthetic test data: made-up versions and changes (CLAUDE.md §5.2).
/** The compare panel (F-15b plan item 16): POI changes listed and outlined; axe in both themes. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { stubApi } from "../../../test/fake-api";
import { SITE_A } from "../fixtures/synthetic/maps";
import { ComparePanel } from "./ComparePanel";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const POI = "7a000000-0000-4000-8000-000000000001";

for (const theme of ["dark", "light"] as const) {
  describe(`the compare panel (${theme})`, () => {
    it("lists a POI moved to another node and outlines it", async () => {
      document.documentElement.dataset.theme = theme;
      stubApi({
        [`GET /v1/sites/${SITE_A}/map-versions/2/compare/3`]: () => ({
          body: { changes: [{ key: `poi:${POI}`, kind: "moved", before: {}, after: {} }] },
        }),
      });
      const onOutline = vi.fn();
      root = createRoot(document.body.appendChild(document.createElement("div")));
      act(() => {
        root?.render(
          <ThemeProvider>
            <QueryClientProvider client={new QueryClient()}>
              <ComparePanel siteId={SITE_A} versions={[2, 3]} onOutline={onOutline} />
            </QueryClientProvider>
          </ThemeProvider>,
        );
      });
      await expect.element(page.getByRole("cell", { name: "POI 7a000000" })).toBeVisible();
      await expect.element(page.getByRole("cell", { name: "Moved" })).toBeVisible();
      await vi.waitFor(() => expect(onOutline).toHaveBeenLastCalledWith(new Set([`poi:${POI}`])));
      await expectNoAxeViolations();
    });
  });
}

describe("capture settings in the compare panel (F-15d TP §7)", () => {
  it("lists each changed setting of a changed POI", async () => {
    const poi = (params: Record<string, number>) => ({
      id: POI,
      nodeId: 6,
      name: "Burner pipe",
      sensorPlatformType: { id: "humanagi.a2w-inspection-kit", major: 1 },
      aim: [{ capture: ["thermal"] }],
      tasks: { thermal: { action: "capture", params } },
    });
    stubApi({
      [`GET /v1/sites/${SITE_A}/map-versions/2/compare/3`]: () => ({
        body: {
          changes: [
            {
              key: `poi:${POI}`,
              kind: "changed",
              before: poi({ emissivity: 0.9 }),
              after: poi({ emissivity: 0.85, frames: 5 }),
            },
            {
              key: "poi:7a000000-0000-4000-8000-000000000002",
              kind: "moved",
              before: poi({}),
              after: poi({ interval_ms: 3000 }),
            },
          ],
        },
      }),
    });
    root = createRoot(document.body.appendChild(document.createElement("div")));
    act(() => {
      root?.render(
        <ThemeProvider>
          <QueryClientProvider client={new QueryClient()}>
            <ComparePanel siteId={SITE_A} versions={[2, 3]} onOutline={() => undefined} />
          </QueryClientProvider>
        </ThemeProvider>,
      );
    });
    await expect.element(page.getByText("Thermal emissivity 0.9 → 0.85")).toBeVisible();
    await expect.element(page.getByText("Thermal frames default → 5")).toBeVisible();
    // A moved POI lists its setting changes too, with the unit word dropped from the label.
    await expect.element(page.getByText("Thermal interval default → 3000")).toBeVisible();
  });
});
