import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "./Button";
import { ConfirmDialog } from "./ConfirmDialog";

function Demo({
  outcome = "succeed",
  initiallyOpen = false,
}: {
  outcome?: "succeed" | "fail";
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Suspend Ana</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        tone="danger"
        title="Suspend Ana Petrova?"
        consequence="Ana loses access to this tenant on her next request. Her other tenants are not affected."
        confirmLabel="Suspend Ana"
        onConfirm={() =>
          new Promise<void>((resolve, reject) =>
            setTimeout(
              () =>
                outcome === "succeed" ? resolve() : reject(new Error("The server did not answer.")),
              300,
            ),
          )
        }
      />
    </>
  );
}

const meta = { title: "Components/ConfirmDialog", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = { args: { initiallyOpen: true } };

export const Confirms: Story = {
  play: async ({ canvasElement }) => {
    const opener = within(canvasElement).getByRole("button", { name: "Suspend Ana" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("alertdialog", { name: "Suspend Ana Petrova?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Suspend Ana" }));
    await expect(within(dialog).getByRole("button", { name: "Suspend Ana" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(opener).toHaveFocus();
  },
};

export const Fails: Story = {
  args: { outcome: "fail" },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Suspend Ana" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Suspend Ana" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("The server did not answer."),
    );
    await expect(dialog).toBeVisible();
  },
};

export const KeyboardCancel: Story = {
  play: async ({ canvasElement }) => {
    const opener = within(canvasElement).getByRole("button", { name: "Suspend Ana" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await expect(opener).toHaveFocus();
  },
};
