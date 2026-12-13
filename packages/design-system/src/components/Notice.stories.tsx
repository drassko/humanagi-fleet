import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test";
import { REQUEST_ID } from "../stories/fixtures/synthetic/people";
import { Notice } from "./Notice";

const meta = {
  title: "Components/Notice",
  component: Notice,
  args: { tone: "info", title: "Invitations expire after 7 days" },
  decorators: [(Story) => <div className="w-lg">{Story()}</div>],
} satisfies Meta<typeof Notice>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Info: Story = {
  args: { children: "Resend an invitation from the user's menu if it expires." },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("status")).toHaveTextContent("Invitations expire");
  },
};

export const Error: Story = {
  args: {
    tone: "error",
    title: "Invitation not sent",
    children:
      "The server did not answer. Try again; if it keeps failing, send the request ID to support.",
    requestId: REQUEST_ID,
  },
  play: async ({ canvasElement }) => {
    const writeText = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("alert")).toHaveTextContent("Invitation not sent");
    await userEvent.click(canvas.getByRole("button", { name: "Copy" }));
    await expect(writeText).toHaveBeenCalledWith(REQUEST_ID);
    await waitFor(() => expect(canvas.getAllByRole("status")[0]).toHaveTextContent("Copied"));
    writeText.mockRestore();
  },
};
