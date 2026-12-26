// Synthetic test data: made-up heights (CLAUDE.md §5.2).
/** The level picker (F-15a plan items 33 and 37): candidate heights, nearest first; both themes with axe. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { LevelPicker } from "./LevelPicker";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

function mount(candidates: number[] | null) {
  const onChoose = vi.fn();
  const onCancel = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <LevelPicker candidates={candidates} onChoose={onChoose} onCancel={onCancel} />
      </ThemeProvider>,
    );
  });
  return { onChoose, onCancel };
}

for (const theme of ["dark", "light"] as const) {
  describe(`the level picker (${theme})`, () => {
    it("offers each level as a node height, nearest first, and returns the one chosen", async () => {
      document.documentElement.dataset.theme = theme;
      const { onChoose } = mount([2.9, 0.4]);
      await expect
        .element(page.getByRole("dialog", { name: "Which level is the node on?" }))
        .toBeVisible();
      await expect.element(page.getByText("nearest the estimate")).toBeVisible();
      await expectNoAxeViolations();
      await page.getByRole("radio", { name: /0\.40 m/ }).click();
      await page.getByRole("button", { name: "Use this level" }).click();
      expect(onChoose).toHaveBeenCalledWith(0.4);
    });
  });
}

describe("the level picker's cancel", () => {
  it("closes without a height", async () => {
    const { onChoose, onCancel } = mount([1, 2]);
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(onCancel).toHaveBeenCalled();
    expect(onChoose).not.toHaveBeenCalled();
  });

  it("is closed without candidates", async () => {
    mount(null);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});
