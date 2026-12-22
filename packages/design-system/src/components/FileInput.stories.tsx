import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { Field } from "./Field";
import { FileInput } from "./FileInput";

// Synthetic file contents (CLAUDE.md §5.2): a few bytes, not a real cloud.
const cloud = () => new File([new Uint8Array(3_844_170)], "site-a.pcd");

function Chooser({ initial = null, error }: { initial?: File | null; error?: string }) {
  const [file, setFile] = useState<File | null>(initial);
  return (
    <div className="w-lg">
      <Field
        label="Point cloud"
        help="The robot's .pcd file, as saved by the mapping run"
        {...(error === undefined ? {} : { error })}
      >
        <FileInput
          value={file}
          onValueChange={setFile}
          accept=".pcd"
          chooseLabel="Choose point cloud"
        />
      </Field>
    </div>
  );
}

const meta = { title: "Components/FileInput", component: Chooser } satisfies Meta<typeof Chooser>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByLabelText("Point cloud");
    await expect(input).toHaveAttribute("type", "file");
    await expect(input).toHaveAttribute("accept", ".pcd");
    await expect(canvas.getByText("No file chosen")).toBeVisible();
    // Keyboard: Tab reaches the native input, whose focus ring shows on the trigger.
    await userEvent.tab();
    await expect(input).toHaveFocus();
  },
};

export const Chosen: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByLabelText<HTMLInputElement>("Point cloud");
    await userEvent.upload(input, cloud());
    await expect(canvas.getByText("site-a.pcd")).toBeVisible();
    await expect(canvas.getByText(/3\.8 MB/)).toBeVisible();
    await expect(input).toHaveAccessibleDescription(/site-a\.pcd/);
  },
};

export const Invalid: Story = {
  args: { error: "This is not a PCD v0.7 binary file." },
  play: async ({ canvasElement }) => {
    const input = within(canvasElement).getByLabelText("Point cloud");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    await expect(input).toHaveAccessibleDescription(/not a PCD v0\.7 binary file/);
  },
};
