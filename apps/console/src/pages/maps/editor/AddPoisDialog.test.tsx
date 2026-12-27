// Synthetic test data: made-up node names (CLAUDE.md §5.2).
/** "Add POIs from named nodes" (F-15b plan item 16; CUJ 1): unreachable nodes can't be ticked; axe. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { AddPoisDialog } from "./AddPoisDialog";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the add POIs dialog (${theme})`, () => {
    it("adds the ticked reachable nodes and lists unreachable ones without a box", async () => {
      document.documentElement.dataset.theme = theme;
      const onAdd = vi.fn();
      root = createRoot(document.body.appendChild(document.createElement("div")));
      act(() => {
        root?.render(
          <ThemeProvider>
            <AddPoisDialog
              open
              onOpenChange={() => undefined}
              candidates={[
                { nodeId: 6, name: "asset-01", reachable: true },
                { nodeId: 9, name: "asset-02", reachable: true },
                { nodeId: 40, name: "stray", reachable: false },
              ]}
              onAdd={onAdd}
            />
          </ThemeProvider>,
        );
      });
      await expect.element(page.getByText("Not reachable from node 0")).toBeVisible();
      expect(page.getByRole("checkbox", { name: /node 40/ }).elements()).toHaveLength(0);
      await expectNoAxeViolations();
      await page.getByRole("checkbox", { name: "Add node 9 asset-02" }).click();
      await page.getByRole("button", { name: "Add 1 POI" }).click();
      expect(onAdd).toHaveBeenCalledWith([9]);
    });
  });
}
