// Synthetic test data: made-up POIs and findings (CLAUDE.md §5.2).
/** The POI table (F-15b plan item 16): one row per POI with its findings; axe in both themes. */
import type { DocPoi, Finding } from "@humanagi/shared/maps/editor";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { PoiTable } from "./PoiTable";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const A = "7a000000-0000-4000-8000-000000000001";
const POIS: DocPoi[] = [
  { id: A, nodeId: 6, name: "Pump P-101", sensorPlatformType: null, aim: [], tasks: {} },
  {
    id: "7a000000-0000-4000-8000-000000000002",
    nodeId: 9,
    name: "Valve V-7",
    sensorPlatformType: { id: "humanagi.a2w-inspection-kit", major: 1 },
    aim: [{ capture: ["acoustic"] }],
    tasks: {},
  },
];
const FINDINGS: Finding[] = [
  { rule: "poi_no_aim", id: `poi:${A}`, severity: "warning", detail: "No aim yet" },
];

for (const theme of ["dark", "light"] as const) {
  describe(`the POI table (${theme})`, () => {
    it("lists each POI with its node, steps and findings, and selects one", async () => {
      document.documentElement.dataset.theme = theme;
      const onSelect = vi.fn();
      root = createRoot(document.body.appendChild(document.createElement("div")));
      act(() => {
        root?.render(
          <ThemeProvider>
            <PoiTable pois={POIS} findings={FINDINGS} onSelect={onSelect} />
          </ThemeProvider>,
        );
      });
      await expect.element(page.getByText("Pump P-101")).toBeVisible();
      await expect.element(page.getByText("1 warning")).toBeVisible();
      await expect.element(page.getByText("None")).toBeVisible();
      await expectNoAxeViolations();
      await page.getByRole("button", { name: "Select POI" }).first().click();
      expect(onSelect).toHaveBeenCalledWith(A);
    });
  });
}
