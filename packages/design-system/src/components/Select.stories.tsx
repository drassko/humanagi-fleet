import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { ROLES } from "../stories/fixtures/synthetic/people";
import { Field } from "./Field";
import { Select } from "./Select";

function RolePicker({ initial = null }: { initial?: string | null }) {
  const [value, setValue] = useState<string | null>(initial);
  return (
    <div className="w-80">
      <Field label="Role">
        <Select
          options={ROLES}
          value={value}
          onValueChange={setValue}
          placeholder="Choose a role"
        />
      </Field>
    </div>
  );
}

const meta = { title: "Components/Select", component: RolePicker } satisfies Meta<
  typeof RolePicker
>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const WithValue: Story = { args: { initial: "operator" } };

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("combobox", { name: "Role" }));
    await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
  },
};

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const trigger = within(canvasElement).getByRole("combobox", { name: "Role" });
    trigger.focus();
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
    await userEvent.keyboard("Op");
    await waitFor(() => expect(screen.getByRole("option", { name: /Operator/ })).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(trigger).toHaveTextContent("Operator"));
    // Reopen only once the list has closed and focus is back on the trigger:
    // a key pressed while the popup is still closing is lost (a CI flake).
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await expect(trigger).toHaveFocus();
  },
};
