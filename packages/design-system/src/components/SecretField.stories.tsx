import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, spyOn, userEvent, waitFor, within } from "storybook/test";
import { ONE_TIME_CODE } from "../stories/fixtures/synthetic/people";
import { SecretField } from "./SecretField";

const meta = {
  title: "Components/SecretField",
  component: SecretField,
  args: { label: "One-time code", value: ONE_TIME_CODE, onCopy: fn() },
  decorators: [(Story) => <div className="w-96">{Story()}</div>],
} satisfies Meta<typeof SecretField>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  play: async ({ args, canvasElement }) => {
    const writeText = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const canvas = within(canvasElement);
    const input = canvas.getByRole("textbox", { name: "One-time code" });
    await expect(input).toHaveAttribute("readonly");
    await expect(input).toHaveAccessibleDescription(
      "Shown once. Copy it now; it cannot be shown again.",
    );
    await userEvent.click(canvas.getByRole("button", { name: "Copy" }));
    await expect(writeText).toHaveBeenCalledWith(ONE_TIME_CODE);
    await waitFor(() => expect(canvas.getByRole("status")).toHaveTextContent("Copied"));
    await expect(args.onCopy).toHaveBeenCalled();
    writeText.mockRestore();
  },
};
