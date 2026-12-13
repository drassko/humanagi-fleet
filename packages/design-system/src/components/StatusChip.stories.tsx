import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";
import { StatusChip, type RobotStatus } from "./StatusChip";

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

const meta = {
  title: "Components/StatusChip",
  component: StatusChip,
  args: { status: "inspecting" },
} satisfies Meta<typeof StatusChip>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AllStates: Story = {
  render: () => (
    <div className="flex flex-wrap gap-2">
      {ALL.map((status) => (
        <StatusChip key={status} status={status} />
      ))}
    </div>
  ),
};

export const Offline: Story = {
  // Four minutes before the moment the story renders, so the text is stable.
  render: () => <StatusChip status="offline" lastSeen={new Date(Date.now() - 4 * 60_000)} />,
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText("Offline · 4 min ago")).toBeVisible();
  },
};
