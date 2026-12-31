// Synthetic test data: a made-up POI (CLAUDE.md §5.2). The kit view is the shared A2W_KIT, whose
// values come from the real launch descriptors.
/**
 * Capture settings in the POI panel (F-15d plan item 33; TP §7): each field kind, commit on
 * blur and on Enter, an empty commit resetting, "Enter a number", reset, "Not set", the fixed
 * line and "No settings", warnings with the badge's word, blocks as field errors, axe in both
 * themes.
 */
import { taskFindings, type DocPoi, type MapDocument } from "@humanagi/shared/maps/editor";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { SYNTHETIC_KIT } from "@humanagi/shared/maps/editor/fixtures";
import { A2W_KIT } from "../fixtures/synthetic/maps";
import { CaptureSettings, type CaptureSettingsProps } from "./CaptureSettings";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const ID = "7a000000-0000-4000-8000-000000000001";
const POI: DocPoi = {
  id: ID,
  nodeId: 6,
  name: "Burner pipe",
  sensorPlatformType: { id: A2W_KIT.id, major: 1 },
  aim: [{ capture: ["thermal", "acoustic", "ultrasonic", "visual"] }],
  tasks: {},
};

const findingsOf = (poi: DocPoi) =>
  taskFindings(
    {
      nodes: [],
      edges: [],
      zones: [],
      notes: [],
      pois: [poi],
      settings: { assumedRobotSpeedMps: 0.5 },
      extraKeys: [],
      header: { mapId: null, mapName: null, graphId: null, graphName: null },
    } satisfies MapDocument,
    [A2W_KIT],
  );

function mount(over: Partial<CaptureSettingsProps> = {}) {
  const onTask = vi.fn();
  const poi = over.poi ?? POI;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <CaptureSettings
          poi={poi}
          type={A2W_KIT}
          findings={findingsOf(poi)}
          editing
          onTask={onTask}
          {...over}
        />
      </ThemeProvider>,
    );
  });
  return { onTask };
}

for (const theme of ["dark", "light"] as const) {
  describe(`capture settings (${theme})`, () => {
    it("shows one block per capturing slot, the fixed line and No settings", async () => {
      document.documentElement.dataset.theme = theme;
      mount({
        poi: {
          ...POI,
          tasks: { thermal: { action: "capture", params: { frames: 25 } } },
        },
      });
      await expect.element(page.getByText("Optris PI 400: Capture")).toBeVisible();
      await expect.element(page.getByText(/Sorama L642V\+: Leak detection/)).toBeVisible();
      await expect.element(page.getByText("· No settings")).toBeVisible();
      await expect.element(page.getByText(/Duration\s*15 s, fixed/)).toBeVisible();
      await expect.element(page.getByLabelText("Reflected temp · °C")).toBeVisible();
      await expect.element(page.getByLabelText("Interval · ms")).toBeVisible();
      await expect.element(page.getByText("Warning", { exact: true })).toBeVisible();
      await expect
        .element(page.getByText(/Frames 25 is above 20: the robot will use 20/))
        .toBeVisible();
      await expectNoAxeViolations();
    });
  });
}

describe("capture settings edits", () => {
  it("commits a number on Enter and on blur, not on each keystroke", async () => {
    const { onTask } = mount();
    const emissivity = page.getByLabelText("Emissivity");
    await userEvent.clear(emissivity);
    await userEvent.type(emissivity, "0.85");
    expect(onTask).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onTask).toHaveBeenLastCalledWith({
      kind: "set",
      slot: "thermal",
      param: "emissivity",
      value: 0.85,
    });
    const frames = page.getByLabelText("Frames");
    await userEvent.clear(frames);
    await userEvent.type(frames, "5");
    await userEvent.tab();
    expect(onTask).toHaveBeenLastCalledWith({
      kind: "set",
      slot: "thermal",
      param: "frames",
      value: 5,
    });
  });

  it("refuses a non-number and resets on an empty commit", async () => {
    const changed: DocPoi = {
      ...POI,
      tasks: { thermal: { action: "capture", params: { frames: 5 } } },
    };
    const { onTask } = mount({ poi: changed });
    const frames = page.getByLabelText("Frames");
    await userEvent.clear(frames);
    await userEvent.type(frames, "many");
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Enter a number")).toBeVisible();
    expect(onTask).not.toHaveBeenCalled();
    await userEvent.clear(frames);
    await userEvent.keyboard("{Enter}");
    expect(onTask).toHaveBeenLastCalledWith({ kind: "reset", slot: "thermal", param: "frames" });
  });

  it("shows a changed value against its default, with a reset button", async () => {
    const changed: DocPoi = {
      ...POI,
      tasks: { thermal: { action: "capture", params: { emissivity: 0.85 } } },
    };
    const { onTask } = mount({ poi: changed });
    await expect.element(page.getByText("Changed from default (0.95)")).toBeVisible();
    await page.getByRole("button", { name: "Reset emissivity" }).click();
    expect(onTask).toHaveBeenLastCalledWith({
      kind: "reset",
      slot: "thermal",
      param: "emissivity",
    });
  });

  it("blocks a rejected value as the field's error", async () => {
    mount({
      poi: { ...POI, tasks: { thermal: { action: "capture", params: { interval_ms: -5 } } } },
    });
    await expect
      .element(page.getByText("Interval -5 ms is below 0 ms: the descriptor rejects it"))
      .toBeVisible();
  });

  it("sets a nullable value to not set, and warns about an unconfirmed one", async () => {
    const withRoi: DocPoi = {
      ...POI,
      tasks: {
        thermal: { action: "capture", params: { reflected_temp_c: 30 } },
        visual: { action: "capture", params: { roi: "0,0,10,10" } },
      },
    };
    const { onTask } = mount({ poi: withRoi });
    await expect.element(page.getByText(/The format of ROI is unconfirmed/)).toBeVisible();
    await page.getByRole("checkbox", { name: "Reflected temp not set" }).click();
    expect(onTask).toHaveBeenLastCalledWith({
      kind: "set",
      slot: "thermal",
      param: "reflected_temp_c",
      value: null,
    });
  });

  it("is read-only without the lease, every control included", () => {
    mount({
      editing: false,
      poi: { ...POI, tasks: { thermal: { action: "capture", params: { frames: 5 } } } },
    });
    expect(page.getByRole("button", { name: /^Reset/ }).elements()).toHaveLength(0);
    expect(page.getByRole("checkbox").elements()).toHaveLength(0);
    for (const label of ["Emissivity", "Frames", "Reflected temp · °C", "ROI"]) {
      expect((page.getByLabelText(label).element() as HTMLInputElement).readOnly, label).toBe(true);
    }
  });

  it("shows an enum and a boolean as read-only text without the lease (synthetic kit)", () => {
    mount({
      editing: false,
      type: SYNTHETIC_KIT,
      poi: {
        ...POI,
        sensorPlatformType: { id: SYNTHETIC_KIT.id, major: 1 },
        aim: [{ capture: ["probe"] }],
      },
      findings: [],
    });
    expect(page.getByRole("checkbox").elements()).toHaveLength(0);
    expect(page.getByRole("combobox").elements()).toHaveLength(0);
    expect((page.getByLabelText("Mode").element() as HTMLInputElement).value).toBe("fast");
    expect((page.getByLabelText("ON").element() as HTMLInputElement).value).toBe("true");
  });

  it("shows nothing for a POI that captures with no slot of the kit", () => {
    mount({ poi: { ...POI, aim: [{ capture: [] }] } });
    expect(page.getByText("Capture settings").elements()).toHaveLength(0);
  });
});
