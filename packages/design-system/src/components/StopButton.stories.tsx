import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, fn, userEvent, waitFor, within } from "storybook/test";
import { STOP_HINT, StopButton } from "./StopButton";

const meta = {
  title: "Components/StopButton",
  component: StopButton,
  args: {
    robotName: "Q-07",
    onStop: fn(),
    effectLine: "Q-07 will hold an error until someone resets it.",
  },
} satisfies Meta<typeof StopButton>;
export default meta;
type Story = StoryObj<typeof meta>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The hint is always shown (rule 3). */
export const Default: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole("button", { name: "Stop Q-07" })).toBeVisible();
    await expect(canvas.getByText(STOP_HINT)).toBeVisible();
  },
};

/** Held for 600 ms: the stop is sent once. */
export const Held: Story = {
  play: async ({ args, canvasElement }) => {
    const button = within(canvasElement).getByRole("button", { name: "Stop Q-07" });
    await fireEvent.pointerDown(button, { button: 0 });
    await waitFor(() => expect(args.onStop).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await fireEvent.pointerUp(button);
  },
};

/** Released before 600 ms, or a plain click: nothing is sent. */
export const ReleasedEarly: Story = {
  play: async ({ args, canvasElement }) => {
    const button = within(canvasElement).getByRole("button", { name: "Stop Q-07" });
    await fireEvent.pointerDown(button, { button: 0 });
    await sleep(200);
    await fireEvent.pointerUp(button);
    await userEvent.click(button);
    await sleep(800);
    await expect(args.onStop).not.toHaveBeenCalled();
  },
};

/** From the keyboard: Enter held for 600 ms sends; a single press does not. */
export const KeyboardHold: Story = {
  play: async ({ args, canvasElement }) => {
    const button = within(canvasElement).getByRole("button", { name: "Stop Q-07" });
    button.focus();
    await userEvent.keyboard("{Enter}");
    await sleep(800);
    await expect(args.onStop).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter>}");
    await waitFor(() => expect(args.onStop).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    await userEvent.keyboard("{/Enter}");
  },
};

/** With the latest stop request's outcome under the hint. */
export const WithOutcome: Story = {
  args: { outcome: "Sent · waiting for Q-07" },
};
