import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Checkbox } from "./Checkbox";

function Demo({ initial, indeterminate = false }: { initial: boolean; indeterminate?: boolean }) {
  const [checked, setChecked] = useState(initial);
  return (
    <Checkbox
      aria-label="Select Ana Petrova"
      checked={checked}
      indeterminate={indeterminate}
      onCheckedChange={setChecked}
    />
  );
}

const meta = {
  title: "Components/Checkbox",
  component: Demo,
  args: { initial: false },
} satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Unchecked: Story = {};
export const Checked: Story = { args: { initial: true } };
export const Indeterminate: Story = {
  args: { indeterminate: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("checkbox")).toHaveAttribute(
      "aria-checked",
      "mixed",
    );
  },
};
export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const box = within(canvasElement).getByRole("checkbox", { name: "Select Ana Petrova" });
    await userEvent.tab();
    await expect(box).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect(box).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard(" ");
    await expect(box).toHaveAttribute("aria-checked", "false");
  },
};
