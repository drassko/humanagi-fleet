import type { Meta, StoryObj } from "@storybook/react-vite";
import { KpiTile } from "./KpiTile";

const meta = {
  title: "Components/KpiTile",
  component: KpiTile,
  args: { label: "Robots working", value: 5 },
  decorators: [
    (Story) => (
      <div className="w-64">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof KpiTile>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { unit: "/ 9", delta: "2 charging · 1 offline" },
};

/** A delta that is bad for the user reads in sev-alarm. */
export const BadDelta: Story = {
  args: {
    label: "Open alarms",
    value: 3,
    delta: "2 unacknowledged",
    deltaTone: "bad",
  },
};

/** No data yet: the value is a dash and the empty text takes the delta line. */
export const Empty: Story = {
  args: {
    label: "Open alarms",
    value: null,
    emptyText: "No alarm data yet. Alarms appear once inspections are analysed.",
  },
};
