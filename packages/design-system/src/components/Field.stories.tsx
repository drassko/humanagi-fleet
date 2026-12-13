import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, within } from "storybook/test";
import { Field } from "./Field";
import { TextInput } from "./TextInput";

function Demo(props: {
  label: string;
  unit?: string;
  help?: string;
  error?: string;
  required?: boolean;
}) {
  const [value, setValue] = useState("");
  return (
    <div className="w-80">
      <Field {...props}>
        <TextInput value={value} onValueChange={setValue} />
      </Field>
    </div>
  );
}

const meta = {
  title: "Components/Field",
  component: Demo,
  args: { label: "Email" },
} satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { help: "We send the invitation to this address." },
  play: async ({ canvasElement }) => {
    const input = within(canvasElement).getByRole("textbox", { name: "Email" });
    await expect(input).toHaveAccessibleDescription("We send the invitation to this address.");
  },
};
export const WithUnit: Story = {
  args: { label: "Alarm level", unit: "°C", help: "Above this value an alarm is raised." },
};
export const Required: Story = {
  args: { required: true },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("textbox")).toHaveAttribute(
      "aria-required",
      "true",
    );
  },
};
export const WithError: Story = {
  args: {
    help: "We send the invitation to this address.",
    error: "Enter an email address, such as name@example.com.",
  },
  play: async ({ canvasElement }) => {
    const input = within(canvasElement).getByRole("textbox", { name: "Email" });
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(
      "Enter an email address, such as name@example.com.",
    );
    await expect(
      within(canvasElement).queryByText("We send the invitation to this address."),
    ).toBeNull();
  },
};
