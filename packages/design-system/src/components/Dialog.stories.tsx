import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { Field } from "./Field";
import { TextInput } from "./TextInput";

function Demo({
  dismissible = true,
  initiallyOpen = false,
}: {
  dismissible?: boolean;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [name, setName] = useState("");
  return (
    <>
      <Button variant="primary" onClick={() => setOpen(true)}>
        Add site
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        dismissible={dismissible}
        title="Add a site"
        description="Sites group robots, maps and routes."
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>
              Add site
            </Button>
          </>
        }
      >
        <Field label="Site name">
          <TextInput value={name} onValueChange={setName} />
        </Field>
      </Dialog>
    </>
  );
}

const meta = { title: "Components/Dialog", component: Demo } satisfies Meta<typeof Demo>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = { args: { initiallyOpen: true } };

export const Keyboard: Story = {
  play: async ({ canvasElement }) => {
    const opener = within(canvasElement).getByRole("button", { name: "Add site" });
    await userEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Add a site" });
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    // Base UI's focus guards sit outside the dialog and send focus back in.
    for (let i = 0; i < 6; i++) {
      await userEvent.tab();
      await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    }
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await expect(opener).toHaveFocus();
  },
};

export const NotDismissible: Story = {
  args: { dismissible: false },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Add site" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a site" });
    await waitFor(() => expect(dialog).toBeVisible());
    await userEvent.keyboard("{Escape}");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(dialog).toBeVisible();
    await expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
  },
};
