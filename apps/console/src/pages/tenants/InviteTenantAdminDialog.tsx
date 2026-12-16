import { Button, Dialog, Field, Notice, TextInput } from "@humanagi/design-system";
import { useState } from "react";
import { ApiError } from "../people-api";
import { InvitationResult, SEND_SEPARATELY } from "../users/InvitationResult";
import { isTimeout, isUnavailable, refusalField, tenantRefusalText } from "./labels";
import { useInviteTenantAdmin, type Issued, type TenantSummary } from "./tenants-api";

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Re-invite the first admin of a tenant still awaiting one (F-39 decision D2,
 * §7, plan item 36): a new link and code. The reason is optional; after a
 * create timed out it is filled in with the recovery reason.
 */
export function InviteTenantAdminDialog({
  tenant,
  initialReason = "",
  open,
  onOpenChange,
}: {
  tenant: TenantSummary;
  initialReason?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const invite = useInviteTenantAdmin(tenant.tenantId);
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [reason, setReason] = useState(initialReason);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<unknown>(null);
  const [issued, setIssued] = useState<Issued | null>(null);

  const send = async () => {
    const next: Record<string, string> = {};
    if (!EMAIL.test(email.trim()))
      next["email"] = "Enter an email address, such as name@example.com.";
    if (firstName.trim() === "") next["firstName"] = "Enter the first name.";
    if (lastName.trim() === "") next["lastName"] = "Enter the last name.";
    if (reason.trim().length > 500) next["reason"] = "Use at most 500 characters.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFailure(null);
    try {
      setIssued(
        await invite.mutateAsync({
          admin: { email: email.trim(), firstName: firstName.trim(), lastName: lastName.trim() },
          reason: reason.trim() === "" ? null : reason.trim(),
        }),
      );
    } catch (err) {
      if (refusalField(err) === "email") setErrors({ email: tenantRefusalText(err) });
      else setFailure(err);
    }
  };

  const fieldError = (key: string) => (errors[key] === undefined ? {} : { error: errors[key] });
  const sending = invite.isPending;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      dismissible={issued !== null || !sending}
      title={
        issued === null
          ? `Re-invite the first admin of ${tenant.name}`
          : `Invitation for ${firstName.trim() || email.trim()} created`
      }
      description={
        issued === null
          ? "Issues a new link and code for the tenant's first admin."
          : issued.code === undefined
            ? "Send the link to the first admin."
            : `This code is shown once. ${SEND_SEPARATELY}`
      }
      footer={
        issued === null ? (
          <>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant="primary" loading={sending} onClick={() => void send()}>
              {isUnavailable(failure)
                ? "Try again"
                : isTimeout(failure)
                  ? "Send again"
                  : "Send invitation"}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        )
      }
    >
      {issued !== null ? (
        <InvitationResult invitation={issued} />
      ) : (
        <div className="flex flex-col gap-4">
          {failure === null ? null : (
            <Notice
              tone="error"
              title="Invitation not sent"
              {...(failure instanceof ApiError && failure.requestId !== undefined
                ? { requestId: failure.requestId }
                : {})}
            >
              {tenantRefusalText(failure)}
            </Notice>
          )}
          <Field label="Email" required {...fieldError("email")}>
            <TextInput
              type="email"
              value={email}
              onValueChange={setEmail}
              placeholder="name@example.com"
            />
          </Field>
          <Field label="First name" required {...fieldError("firstName")}>
            <TextInput value={firstName} onValueChange={setFirstName} />
          </Field>
          <Field label="Last name" required {...fieldError("lastName")}>
            <TextInput value={lastName} onValueChange={setLastName} />
          </Field>
          <Field
            label="Reason"
            {...(errors["reason"] === undefined
              ? { help: "Optional. Recorded in the tenant's audit log." }
              : { error: errors["reason"] })}
          >
            <TextInput value={reason} onValueChange={setReason} />
          </Field>
        </div>
      )}
    </Dialog>
  );
}
