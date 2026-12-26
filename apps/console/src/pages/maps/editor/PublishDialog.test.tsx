// Synthetic test data: made-up findings, edges and zones (CLAUDE.md §5.2).
/**
 * The publish dialog (F-15a plan items 33 and 37): the summary, inherited
 * findings acknowledged one by one, the old map's zones after a re-map, a
 * blocking finding keeping Publish disabled, a refusal's reasons; axe.
 */
import type { Finding } from "@humanagi/shared/maps/editor";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { Refused } from "./editor-api";
import { PublishDialog, type PublishDialogProps } from "./PublishDialog";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const ISLAND: Finding = {
  rule: "island",
  id: "node:7",
  severity: "inheritable",
  detail: "Node 7 isn't connected to node 0.",
};
const BLOCK: Finding = {
  rule: "node_in_no_go",
  id: "node:3",
  severity: "blocks",
  detail: "Node 3 is inside Pit.",
};

function mount(over: Partial<PublishDialogProps> = {}) {
  const onPublish = vi.fn((): Promise<void> => Promise.resolve());
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <PublishDialog
          open
          onOpenChange={() => undefined}
          inheritable={[ISLAND]}
          blocking={[]}
          summary={{
            compiledEdges: 2,
            blindEdges: [[4, 5]],
            speedsRaised: [{ a: 1, b: 2, from: 0.3, to: 0.6 }],
          }}
          compiled={[{ a: 2, b: 3, speed: 0.3 }]}
          oldZones={null}
          importedBase={false}
          onPublish={onPublish}
          {...over}
        />
      </ThemeProvider>,
    );
  });
  return { onPublish };
}

for (const theme of ["dark", "light"] as const) {
  describe(`the publish dialog (${theme})`, () => {
    it("lists every blind edge, raised and compiled speed, and publishes once the inherited finding is acknowledged", async () => {
      document.documentElement.dataset.theme = theme;
      const { onPublish } = mount();
      await expect.element(page.getByText("2–3 0.3 m/s")).toBeVisible();
      await expect.element(page.getByText("4–5")).toBeVisible();
      await expect.element(page.getByText("1–2 0.3 → 0.6 m/s")).toBeVisible();
      const publish = page.getByRole("button", { name: "Publish", exact: true });
      await expect.element(publish).toHaveAttribute("aria-disabled", "true");
      await page
        .getByRole("checkbox", { name: "Acknowledge: Node 7 isn't connected to node 0." })
        .click();
      await expectNoAxeViolations();
      await publish.click();
      expect(onPublish).toHaveBeenCalledWith({ acknowledged: ["island:node:7"] });
    });
  });
}

describe("the publish dialog's other states", () => {
  it("keeps Publish disabled while a finding blocks", async () => {
    mount({ inheritable: [], blocking: [BLOCK] });
    await expect.element(page.getByText("Node 3 is inside Pit.")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Publish", exact: true }))
      .toHaveAttribute("aria-disabled", "true");
  });

  it("asks for the old map's zones after a re-map and sends their ids", async () => {
    const { onPublish } = mount({
      inheritable: [],
      importedBase: true,
      oldZones: [{ id: "6f000000-0000-4000-8000-000000000001", label: "No-go zone · Pit" }],
    });
    await expect.element(page.getByText("No-go zone · Pit")).toBeVisible();
    await page.getByRole("checkbox", { name: "I've redrawn the zones that still apply" }).click();
    await page.getByRole("button", { name: "Publish to hand over" }).last().click();
    expect(onPublish).toHaveBeenCalledWith({
      acknowledged: [],
      oldZoneIds: ["6f000000-0000-4000-8000-000000000001"],
    });
  });

  it("shows a refusal's reasons", async () => {
    const onPublish = vi.fn(() =>
      Promise.reject(
        new Refused(422, "findings-block", "req-1", "1 finding blocks publishing.", [
          { code: "island", detail: "Node 9 isn't connected." },
        ]),
      ),
    );
    mount({ inheritable: [], onPublish });
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect.element(page.getByText("Node 9 isn't connected.")).toBeVisible();
  });
});
