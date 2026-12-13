import type { Meta, StoryObj } from "@storybook/react-vite";
import { UserPlus } from "lucide-react";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { Button } from "../components/Button";
import { Combobox } from "../components/Combobox";
import { Dialog } from "../components/Dialog";
import { Field } from "../components/Field";
import { Notice } from "../components/Notice";
import { SecretField } from "../components/SecretField";
import { Select } from "../components/Select";
import { TextInput } from "../components/TextInput";
import { INVITE_LINK, ONE_TIME_CODE, REQUEST_ID, ROLES, SITES } from "./fixtures/synthetic/people";

type Step = "form" | "failed" | "sent";

/** Invite a person to the tenant (F-31): email, name, role and site scope; then the link and one-time code. */
function InviteFlow({ outcome = "succeed" }: { outcome?: "succeed" | "fail" }) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("form");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<string | null>(null);
  const [sites, setSites] = useState<string[] | "all">([]);
  const [emailError, setEmailError] = useState<string | undefined>(undefined);

  const reset = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setStep("form");
      setEmailError(undefined);
    }
  };
  const submit = () => {
    if (!email.includes("@")) {
      setEmailError("Enter an email address, such as name@example.com.");
      return;
    }
    setEmailError(undefined);
    setStep(outcome === "succeed" ? "sent" : "failed");
  };

  return (
    <>
      <Button variant="primary" icon={UserPlus} onClick={() => reset(true)}>
        Invite a person
      </Button>
      <Dialog
        open={open}
        onOpenChange={reset}
        dismissible={step !== "form" || email === ""}
        title={step === "sent" ? `Invitation for ${name || email} created` : "Invite a person"}
        description={
          step === "sent"
            ? "Send the link and the code by different channels. The invitation expires in 7 days."
            : "They get the role you choose in the sites you choose."
        }
        footer={
          step === "sent" ? (
            <Button variant="primary" onClick={() => reset(false)}>
              Done
            </Button>
          ) : (
            <>
              <Button onClick={() => reset(false)}>Cancel</Button>
              <Button variant="primary" onClick={submit}>
                Send invitation
              </Button>
            </>
          )
        }
      >
        {step === "sent" ? (
          <div className="flex flex-col gap-4">
            <Field label="Invitation link">
              <TextInput value={INVITE_LINK} copyable />
            </Field>
            <SecretField label="One-time code" value={ONE_TIME_CODE} />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {step === "failed" ? (
              <Notice tone="error" title="Invitation not sent" requestId={REQUEST_ID}>
                The server did not answer. Try again; if it keeps failing, send the request ID to
                support.
              </Notice>
            ) : null}
            <Field
              label="Email"
              required
              {...(emailError === undefined ? {} : { error: emailError })}
            >
              <TextInput
                type="email"
                value={email}
                onValueChange={setEmail}
                placeholder="name@example.com"
              />
            </Field>
            <Field label="Name" help="Shown in the console and in the audit log.">
              <TextInput value={name} onValueChange={setName} />
            </Field>
            <Field label="Role">
              <Select
                options={ROLES}
                value={role}
                onValueChange={setRole}
                placeholder="Choose a role"
              />
            </Field>
            <Field label="Sites" help="The role applies only in these sites.">
              <Combobox
                multiple
                options={SITES}
                allOption={{ label: "All sites, including future sites" }}
                value={sites}
                onValueChange={setSites}
                placeholder="Choose sites"
              />
            </Field>
          </div>
        )}
      </Dialog>
    </>
  );
}

const meta = { title: "Compositions/Invite flow", component: InviteFlow } satisfies Meta<
  typeof InviteFlow
>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Tab until the focused element is the named button. */
async function tabTo(name: string) {
  for (let i = 0; i < 12; i++) {
    if (document.activeElement?.textContent === name) return;
    await userEvent.tab();
  }
  throw new Error(`Tab never reached "${name}"`);
}

async function fillByKeyboard() {
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  const dialog = await screen.findByRole("dialog", { name: "Invite a person" });
  await waitFor(() => expect(within(dialog).getByRole("textbox", { name: /Email/ })).toHaveFocus());
  await userEvent.keyboard("marko.ilic@example.test");
  await userEvent.tab();
  await userEvent.keyboard("Marko Ilić");
  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}");
  await waitFor(() => expect(screen.getByRole("listbox")).toBeVisible());
  await userEvent.keyboard("Op");
  await waitFor(() => expect(screen.getByRole("option", { name: /Operator/ })).toHaveFocus());
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(within(dialog).getByRole("combobox", { name: "Role" })).toHaveTextContent("Operator"),
  );
  // The Select returns focus to its trigger after its closing animation; tab only then.
  await waitFor(() => expect(within(dialog).getByRole("combobox", { name: "Role" })).toHaveFocus());
  await userEvent.tab();
  await expect(within(dialog).getByRole("combobox", { name: /Sites/ })).toHaveFocus();
  await userEvent.keyboard("Plant A");
  await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await waitFor(() =>
    expect(within(dialog).getByRole("button", { name: "Remove Plant A" })).toBeInTheDocument(),
  );
  await userEvent.keyboard("{Escape}");
  await tabTo("Send invitation");
  await userEvent.keyboard("{Enter}");
  return dialog;
}

export const Default: Story = {};

export const Open: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Invite a person" }));
    await screen.findByRole("dialog", { name: "Invite a person" });
  },
};

export const MissingEmail: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole("button", { name: "Invite a person" }));
    const dialog = await screen.findByRole("dialog", { name: "Invite a person" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Send invitation" }));
    await expect(
      within(dialog).getByRole("textbox", { name: /Email/ }),
    ).toHaveAccessibleDescription("Enter an email address, such as name@example.com.");
  },
};

export const SentByKeyboard: Story = {
  play: async () => {
    await fillByKeyboard();
    const sent = await screen.findByRole("dialog", { name: "Invitation for Marko Ilić created" });
    await expect(within(sent).getByRole("textbox", { name: "Invitation link" })).toHaveValue(
      INVITE_LINK,
    );
    await expect(within(sent).getByRole("textbox", { name: "One-time code" })).toHaveValue(
      ONE_TIME_CODE,
    );
  },
};

export const Fails: Story = {
  args: { outcome: "fail" },
  play: async () => {
    const dialog = await fillByKeyboard();
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Invitation not sent"),
    );
    await expect(within(dialog).getByText(REQUEST_ID)).toBeVisible();
  },
};
