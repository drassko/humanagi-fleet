// Synthetic test data: a 3-cell grid, not a real map (CLAUDE.md §5.2).
/**
 * The display grid is painted in the theme's map colours (F-13 drift fix,
 * design system §20.7): the stored codes 0, 100 and 255 become map-free,
 * map-obstacle and map-unknown, and the picture follows the theme. F-14a:
 * through grid-image.ts and the design system's readMapColours.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../shell/ThemeProvider";
import { readMapColours } from "@humanagi/design-system";
import { GridCanvas } from "./GridCanvas";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

/** A 3 × 1 grid image holding the stored codes: free, occupied, unknown. */
function gridUrl(): string {
  const c = document.createElement("canvas");
  c.width = 3;
  c.height = 1;
  const ctx = c.getContext("2d")!;
  // The stored codes as grey levels (the PNG's one channel), opaque.
  const cells = ctx.createImageData(3, 1);
  [0, 100, 255].forEach((v, x) => cells.data.set([v, v, v, 255], x * 4));
  ctx.putImageData(cells, 0, 0);
  return c.toDataURL("image/png");
}

function pixels(): number[][] {
  const canvas = document.querySelector("canvas[role=img]") as HTMLCanvasElement;
  const d = canvas.getContext("2d")!.getImageData(0, 0, 3, 1).data;
  return [0, 1, 2].map((x) => [d[x * 4]!, d[x * 4 + 1]!, d[x * 4 + 2]!]);
}

for (const theme of ["dark", "light"] as const) {
  describe(`the display grid (${theme})`, () => {
    it("paints free, occupied and unknown cells with the theme's map tokens", async () => {
      document.documentElement.dataset.theme = theme;
      const container = document.body.appendChild(document.createElement("div"));
      root = createRoot(container);
      act(() => {
        root?.render(
          <ThemeProvider>
            <GridCanvas url={gridUrl()} label="Display grid of version 1" />
          </ThemeProvider>,
        );
      });
      await expect
        .element(page.getByRole("img", { name: "Display grid of version 1" }))
        .toBeVisible();
      const { free, obstacle, unknown } = readMapColours(document.documentElement);
      const rgb = (c: number[]) => c.slice(0, 3);
      await vi.waitFor(() => expect(pixels()).toEqual([rgb(free), rgb(obstacle), rgb(unknown)]));
      // Obstacles stand out from free ground.
      expect(free).not.toEqual(obstacle);
    });
  });
}
