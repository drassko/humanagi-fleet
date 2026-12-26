import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import type { RobotStatus } from "../reserved/tones";
import { readMapColours } from "./map-markers";
import { MapMarkerSwatch } from "./MapMarkerSwatch";
import { MapZoneSwatch } from "./MapZoneSwatch";

const ALL: RobotStatus[] = [
  "idle",
  "charging",
  "inspecting",
  "guiding",
  "navigating",
  "paused",
  "error",
  "offline",
  "maintenance",
];

/** The three map backgrounds a marker is drawn over (the halo keeps it visible on obstacles). */
const BACKGROUNDS = [
  { name: "Free", className: "bg-hf-map-free" },
  { name: "Unknown", className: "bg-hf-map-unknown" },
  { name: "Obstacle", className: "bg-hf-map-obstacle" },
] as const;

const meta = {
  title: "Components/MapMarkerSwatch",
  component: MapMarkerSwatch,
  args: { status: "navigating" },
} satisfies Meta<typeof MapMarkerSwatch>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AllStates: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {BACKGROUNDS.map((bg) => (
        <div key={bg.name} className="flex flex-col gap-1">
          <span className="text-label text-hf-secondary">{bg.name}</span>
          <div className={`flex flex-wrap items-center gap-3 rounded-md p-3 ${bg.className}`}>
            {ALL.map((status) => (
              <MapMarkerSwatch key={status} status={status} />
            ))}
          </div>
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole("img", { name: "Navigating robot" })).toHaveLength(3);
    await expect(canvas.getAllByRole("img", { name: "Offline robot" })).toHaveLength(3);
    // The map view's resolver reads every colour of the current theme as RGBA.
    const colours = readMapColours(canvasElement);
    for (const rgba of [...Object.values(colours.status), colours.accent, colours.free]) {
      await expect(rgba).toHaveLength(4);
      await expect(rgba[3]).toBe(255);
    }
    await expect(colours.errorRing).toEqual(colours.status.error);
    await expect(colours.free).not.toEqual(colours.obstacle);
  },
};

export const Selected: Story = {
  args: { status: "inspecting", selected: true },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("img", { name: "Inspecting robot, selected" }),
    ).toBeVisible();
  },
};

export const ErrorSelected: Story = {
  args: { status: "error", selected: true },
};

/** Offline at the last known pose, whose last state was an error: hollow, dashed, with the error ring. */
export const OfflineAfterError: Story = {
  args: { status: "navigating", offline: true, error: true },
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("img", { name: "Offline robot, last state error" }),
    ).toBeVisible();
  },
};

export const Maintenance: Story = {
  args: { status: "maintenance" },
};

/** F-15a: the zone styles on the map backgrounds, with the colours the map view reads. */
export const Zones: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {BACKGROUNDS.slice(0, 2).map((bg) => (
        <div
          key={bg.name}
          className={`flex flex-wrap items-center gap-3 rounded-md p-3 ${bg.className}`}
        >
          <MapZoneSwatch kind="wall" />
          <MapZoneSwatch kind="no_go" />
          <MapZoneSwatch kind="speed" limitMps={0.3} />
        </div>
      ))}
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getAllByRole("img", { name: "Speed zone, 0.3 m/s" })).toHaveLength(2);
    const colours = readMapColours(canvasElement);
    await expect(colours.zones.wall).toEqual(colours.status.error);
    await expect(colours.zones.speedOutline).toEqual(colours.status.guiding);
    await expect(colours.zones.speedFill[3]).toBe(31);
    await expect(colours.zones.noGoFill[3]).toBeLessThan(255);
  },
};
