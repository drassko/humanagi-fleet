import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Tabs } from "./Tabs";

const ITEMS = [
  { id: "access", label: "Access" },
  { id: "tenants", label: "Tenants", count: 2 },
  { id: "activity", label: "Activity" },
];

function Demo() {
  const [value, setValue] = useState("access");
  return <Tabs items={ITEMS} value={value} onValueChange={setValue} />;
}

const meta = { title: "Components/Tabs", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.tab();
    await expect(canvas.getByRole("tab", { name: "Access" })).toHaveFocus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(canvas.getByRole("tab", { name: /Tenants/ })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByRole("tab", { name: /Tenants/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  },
};
