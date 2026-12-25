import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, fn, userEvent, within } from "storybook/test";
import { TimeSlider, type TimeSliderProps } from "./TimeSlider";

// Synthetic times (CLAUDE.md §5.2): a 2-hour period from 06:00 UTC.
const FROM = Date.UTC(2026, 11, 25, 6, 0, 0);
const TO = FROM + 2 * 3_600_000;
const formatTime = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const parseTime = (text: string): number | null => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (m === null) return null;
  const ms = Date.UTC(2026, 11, 25, Number(m[1]), Number(m[2]));
  return ms >= FROM && ms <= TO ? ms : null;
};

function Controlled(props: TimeSliderProps) {
  const [value, setValue] = useState(props.value);
  return (
    <TimeSlider
      {...props}
      value={value}
      onValueChange={(v) => {
        setValue(v);
        props.onValueChange(v);
      }}
    />
  );
}

const meta = {
  title: "Components/TimeSlider",
  component: TimeSlider,
  args: {
    label: "Moment",
    from: FROM,
    to: TO,
    value: FROM + 3_600_000,
    step: 2_000,
    formatTime,
    parseTime,
    onValueChange: fn(),
    onValueCommit: fn(),
  },
  render: (args) => <Controlled {...args} />,
  decorators: [
    (Story) => (
      <div className="w-[36rem]">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TimeSlider>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Middle: Story = {};
export const Start: Story = { args: { value: FROM } };
export const End: Story = { args: { value: TO } };

export const TypedTime: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const field = canvas.getByRole("textbox", { name: /Go to/ });
    await userEvent.clear(field);
    await userEvent.type(field, "06:30{Enter}");
    await expect(args.onValueCommit).toHaveBeenCalledWith(FROM + 30 * 60_000);
  },
};

export const Keyboard: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const slider = canvas.getByRole("slider", { name: "Moment" });
    slider.focus();
    await userEvent.keyboard("{PageUp}");
    await expect(args.onValueChange).toHaveBeenCalledWith(FROM + 3_600_000 + 60_000);
  },
};
