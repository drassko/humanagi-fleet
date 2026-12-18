import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { FLEET_CARDS } from "../stories/fixtures/synthetic/fleet";
import { RobotCard } from "./RobotCard";

const [idle, , inspecting] = FLEET_CARDS;
if (idle === undefined || inspecting === undefined) throw new Error("fixture");

const meta = {
  title: "Components/RobotCard",
  component: RobotCard,
  args: inspecting,
  decorators: [
    (Story) => (
      <div className="w-72">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof RobotCard>;
export default meta;
type Story = StoryObj<typeof meta>;

/** One card per status (CLAUDE.md §20.4), as the fleet grid shows them. */
export const AllStatuses: Story = {
  decorators: [
    (Story) => (
      <div className="grid w-full grid-cols-3 gap-4">
        <Story />
      </div>
    ),
  ],
  render: () => (
    <>
      {FLEET_CARDS.map((card) => (
        <RobotCard key={card.name} {...card} />
      ))}
    </>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    // Each card is one link to its robot.
    await expect(canvas.getAllByRole("link")).toHaveLength(FLEET_CARDS.length);
    await expect(canvas.getByText("Offline · 12 min ago")).toBeVisible();
  },
};

export const Running: Story = {
  play: async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByRole("progressbar", { name: "Route A · waypoint 4 of 9" }),
    ).toHaveAttribute("aria-valuenow", "4");
  },
};

export const Selected: Story = { args: { selected: true } };

/** The latched error's reason as the alert line. */
export const LatchedError: Story = {
  args: {
    ...idle,
    status: "error",
    task: "Ready · no mission",
    alert: { tone: "error", text: "Stop request · 09:42", more: 2 },
  },
};

/** A robot back online, still running after its stop request expired (F-10 Goal 5). */
export const SendNewStopPrompt: Story = {
  args: {
    ...inspecting,
    alert: { tone: "warning", text: "Stop not confirmed · send a new stop" },
  },
};

/** A robot that has not reported battery or signal yet. */
export const UnknownTelemetry: Story = {
  args: { ...idle, batteryPercent: null, signalPercent: null, updated: "Updated just now" },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("img", { name: "Battery unknown" })).toBeVisible();
    await expect(canvas.getByRole("img", { name: "Signal unknown" })).toBeVisible();
  },
};
