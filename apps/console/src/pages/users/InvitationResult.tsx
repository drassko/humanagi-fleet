import { Field, Notice, SecretField, TextInput } from "@humanagi/design-system";
import type { Invitation } from "../people-api";

/**
 * The link and the shown-once code (F-31 §10). The code lives only in this
 * component's props: never logged, stored or put in a URL (rule 15), and gone
 * when the dialog closes. F-39's tenant dialogs pass only the link and code.
 */
export function InvitationResult({
  invitation,
}: {
  invitation: Pick<Invitation, "link" | "code" | "codeWithheld">;
}) {
  return (
    <div className="flex flex-col gap-4">
      <Field label="Invitation link" help="It carries no secret.">
        <TextInput value={invitation.link} copyable />
      </Field>
      {invitation.code === undefined ? null : (
        <SecretField label="One-time code" value={invitation.code} />
      )}
      {invitation.codeWithheld === "used" ? (
        <Notice tone="info" title="No new code">
          This person already chose a password; ask them to sign in with it. If they forgot it, the
          platform operator can reset it.
        </Notice>
      ) : null}
      {invitation.code === undefined && invitation.codeWithheld === undefined ? (
        <Notice tone="info" title="No code needed">
          This person already has an account; they sign in with it.
        </Notice>
      ) : null}
    </div>
  );
}

export const SEND_SEPARATELY =
  "Send the link and the code separately. The invitation expires in 7 days.";
