import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { Telemetry } from "./Telemetry";

const meta = {
  title: "Components/Telemetry",
  component: Telemetry,
  args: { batteryPercent: 64, signalPercent: 75, children: "Updated 2 s ago" },
} satisfies Meta<typeof Telemetry>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** The three battery bands: above 30 %, 15–30 %, below 15 %. */
export const BatteryLevels: Story = {
  render: () => (
    <div className="flex flex-col gap-2">
      <Telemetry batteryPercent={82} signalPercent={100} />
      <Telemetry batteryPercent={24} signalPercent={50} />
      <Telemetry batteryPercent={9} signalPercent={10} />
      <Telemetry batteryPercent={41} charging signalPercent={0} />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("img", { name: "Battery 41 %, charging" })).toBeVisible();
    await expect(canvas.getByRole("img", { name: "Signal 0 of 4" })).toBeVisible();
  },
};

/** Not reported yet: battery and signal read unknown. */
export const Unknown: Story = {
  args: { batteryPercent: null, signalPercent: null, children: "Updated just now" },
};

/** Offline: zero bars and the wifi-off icon; the StatusChip says Offline. */
export const Offline: Story = {
  args: { batteryPercent: 31, signalPercent: 80, offline: true, children: undefined },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("img", { name: "Signal: offline" })).toBeVisible();
  },
};
