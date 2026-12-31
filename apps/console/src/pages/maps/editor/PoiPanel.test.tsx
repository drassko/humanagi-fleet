// Synthetic test data: made-up POIs, nodes and findings (CLAUDE.md §5.2).
/**
 * The POI panel (F-15b plan item 16; TP §5): sign-labelled angles, findings beside their
 * step, the aim's steps added and reordered, the closing sentence; axe in both themes.
 */
import type { DocPoi, Finding } from "@humanagi/shared/maps/editor";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { A2W_KIT } from "../fixtures/synthetic/maps";
import { AIM_SCOPE, PoiPanel, type PoiPanelProps } from "./PoiPanel";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const ID = "7a000000-0000-4000-8000-000000000001";
const POI: DocPoi = {
  id: ID,
  nodeId: 6,
  name: "Pump P-101",
  sensorPlatformType: { id: A2W_KIT.id, major: 1 },
  aim: [
    { gimbal: { panDeg: -20, tiltDeg: 0 }, capture: ["thermal"] },
    { gimbal: { panDeg: 70, tiltDeg: 0 }, capture: ["visual"] },
  ],
  tasks: {},
};
const LIMIT: Finding = {
  rule: "aim_gimbal_limit",
  id: `poi:${ID}:2`,
  severity: "blocks",
  detail: "Pan 70° is outside the gimbal's -60° to 60°",
};

function mount(over: Partial<PoiPanelProps> = {}) {
  const onAim = vi.fn();
  const onDelete = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <PoiPanel
          poi={POI}
          nodes={[
            { id: 6, name: "asset-01" },
            { id: 9, name: null },
          ]}
          types={[A2W_KIT]}
          findings={[LIMIT]}
          editing
          onRename={() => undefined}
          onMove={() => undefined}
          onAim={onAim}
          onTask={() => undefined}
          onDelete={onDelete}
          {...over}
        />
      </ThemeProvider>,
    );
  });
  return { onAim, onDelete };
}

for (const theme of ["dark", "light"] as const) {
  describe(`the POI panel (${theme})`, () => {
    it("labels each angle with its sign and shows a step's finding beside it", async () => {
      document.documentElement.dataset.theme = theme;
      mount();
      await expect.element(page.getByLabelText("Pan · ° (+ turns right)").first()).toBeVisible();
      await expect.element(page.getByLabelText("Tilt · ° (+ looks up)").first()).toBeVisible();
      await expect
        .element(page.getByLabelText("Body pitch · ° (+ nose down)").first())
        .toBeVisible();
      await expect.element(page.getByText(LIMIT.detail, { exact: false })).toBeVisible();
      await expect.element(page.getByText(AIM_SCOPE)).toBeVisible();
      await expectNoAxeViolations();
    });
  });
}

describe("the POI panel's edits", () => {
  it("adds a step, reorders steps, and ticks a capture slot", async () => {
    const { onAim } = mount();
    await page.getByRole("button", { name: "Add step" }).click();
    expect(onAim).toHaveBeenLastCalledWith({ id: A2W_KIT.id, major: 1 }, [
      ...POI.aim,
      { capture: [] },
    ]);
    await page.getByRole("button", { name: "Move step 2 up" }).click();
    expect(onAim).toHaveBeenLastCalledWith({ id: A2W_KIT.id, major: 1 }, [POI.aim[1], POI.aim[0]]);
    await page.getByRole("checkbox", { name: "Step 1 captures with acoustic" }).click();
    const steps = onAim.mock.lastCall?.[1] as { capture: string[] }[] | undefined;
    expect(steps?.[0]?.capture).toEqual(["thermal", "acoustic"]);
  });

  it("clears a pan to drop the gimbal from the step, and removing the last step clears the kit", async () => {
    const one: DocPoi = { ...POI, aim: [POI.aim[0]!] };
    const { onAim } = mount({ poi: one, findings: [] });
    await userEvent.clear(page.getByLabelText("Pan · ° (+ turns right)"));
    expect(onAim).toHaveBeenLastCalledWith({ id: A2W_KIT.id, major: 1 }, [
      { capture: ["thermal"] },
    ]);
    await page.getByRole("button", { name: "Remove step 1" }).click();
    expect(onAim).toHaveBeenLastCalledWith(null, []);
  });

  it("shows capture settings for a typed POI, with task findings only on their fields (F-15d)", async () => {
    const stray: Finding = {
      rule: "task_param_range",
      id: `poi:${ID}:task:thermal:frames`,
      severity: "warning",
      detail: "Frames 25 is above 20: the robot will use 20",
    };
    mount({
      poi: { ...POI, tasks: { thermal: { action: "capture", params: { frames: 25 } } } },
      findings: [LIMIT, stray],
    });
    await expect.element(page.getByRole("heading", { name: "Capture settings" })).toBeVisible();
    expect(page.getByText(stray.detail, { exact: false }).elements()).toHaveLength(1);
  });

  it("has no capture settings for a POI without a kit", () => {
    mount({ poi: { ...POI, sensorPlatformType: null, aim: [] }, findings: [] });
    expect(page.getByRole("heading", { name: "Capture settings" }).elements()).toHaveLength(0);
  });

  it("is read-only without the lease", () => {
    mount({ editing: false });
    expect(page.getByRole("button", { name: "Add step" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: /Delete POI/ }).elements()).toHaveLength(0);
  });
});
