import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test";
import { INVITE_LINK } from "../stories/fixtures/synthetic/people";
import { Field } from "./Field";
import { TextInput } from "./TextInput";

function Editable() {
  const [value, setValue] = useState("");
  return (
    <div className="w-80">
      <Field label="Site name">
        <TextInput value={value} onValueChange={setValue} placeholder="Plant A" />
      </Field>
    </div>
  );
}

const meta = { title: "Components/TextInput", component: Editable } satisfies Meta<typeof Editable>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ canvasElement }) => {
    const input = within(canvasElement).getByRole("textbox", { name: "Site name" });
    await userEvent.type(input, "Plant C");
    await expect(input).toHaveValue("Plant C");
  },
};

export const Copyable: Story = {
  render: () => (
    <div className="w-lg">
      <Field label="Invitation link">
        <TextInput value={INVITE_LINK} copyable />
      </Field>
    </div>
  ),
  play: async ({ canvasElement }) => {
    const writeText = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("textbox", { name: "Invitation link" })).toHaveAttribute(
      "readonly",
    );
    await userEvent.click(canvas.getByRole("button", { name: "Copy" }));
    await expect(writeText).toHaveBeenCalledWith(INVITE_LINK);
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("Copied"));
    writeText.mockRestore();
  },
};
