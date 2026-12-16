import { Button, Dialog, Field, Notice, TextInput } from "@humanagi/design-system";
import { useState } from "react";
import { ApiError } from "../people-api";
import { InvitationResult, SEND_SEPARATELY } from "../users/InvitationResult";
import {
  ALIAS_PATTERN,
  isTimeout,
  isUnavailable,
  parseDomains,
  refusalField,
  tenantRefusalText,
} from "./labels";
import { useCreateTenant, type Issued, type TenantSummary } from "./tenants-api";

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/**
 * Create a tenant and invite its first admin (F-39 §7, plan item 36). With
 * `resume`, it is "Finish setup": the stored name, alias and domains are
 * filled in and read-only, and the admin fields are empty. A 504 hands over
 * to the page (`onTimeout`), which refreshes the list and offers recovery.
 */
export function CreateTenantDialog({
  resume,
  open,
  onOpenChange,
  onTimeout,
}: {
  resume?: TenantSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The create timed out in api; the alias names the tenant to look for. */
  onTimeout: (alias: string) => void;
}) {
  const create = useCreateTenant();
  const [name, setName] = useState(resume?.name ?? "");
  const [alias, setAlias] = useState(resume?.alias ?? "");
  const [domains, setDomains] = useState(resume?.emailDomains.join(", ") ?? "");
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<unknown>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const locked = resume !== undefined;
  const aliasLocked = locked && resume.alias !== null;

  const send = async () => {
    const next: Record<string, string> = {};
    const list = parseDomains(domains);
    if (name.trim() === "") next["name"] = "Enter the tenant's name.";
    if (!ALIAS_PATTERN.test(alias.trim()))
      next["alias"] =
        "Use lower-case letters, digits and hyphens, starting with a letter or digit.";
    if (list.length === 0) next["domains"] = "Enter at least one email domain.";
    if (list.length > 20) next["domains"] = "Enter at most 20 email domains.";
    if (!EMAIL.test(email.trim()))
      next["email"] = "Enter an email address, such as name@example.com.";
    if (firstName.trim() === "") next["firstName"] = "Enter the first name.";
    if (lastName.trim() === "") next["lastName"] = "Enter the last name.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setFailure(null);
    try {
      setIssued(
        await create.mutateAsync({
          name: name.trim(),
          alias: alias.trim(),
          emailDomains: list,
          admin: { email: email.trim(), firstName: firstName.trim(), lastName: lastName.trim() },
        }),
      );
    } catch (err) {
      if (isTimeout(err)) {
        onTimeout(alias.trim());
        return;
      }
      const field = refusalField(err);
      if (field !== null) setErrors({ [field]: tenantRefusalText(err) });
      else setFailure(err);
    }
  };

  const fieldError = (key: string) => (errors[key] === undefined ? {} : { error: errors[key] });
  const sending = create.isPending;
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      dismissible={issued !== null || !sending}
      title={
        issued !== null
          ? `${name.trim()} created`
          : locked
            ? `Finish setting up ${resume.name}`
            : "Create a tenant"
      }
      {...(issued === null
        ? {}
        : {
            description:
              issued.code === undefined
                ? "Send the link to the first admin."
                : `This code is shown once. ${SEND_SEPARATELY}`,
          })}
      footer={
        issued === null ? (
          <>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant="primary" loading={sending} onClick={() => void send()}>
              {isUnavailable(failure) ? "Try again" : locked ? "Finish setup" : "Create tenant"}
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
              title={locked ? "Setup not finished" : "Tenant not created"}
              {...(failure instanceof ApiError && failure.requestId !== undefined
                ? { requestId: failure.requestId }
                : {})}
            >
              {tenantRefusalText(failure)}
            </Notice>
          )}
          <Field label="Name" required {...fieldError("name")}>
            {locked ? (
              <TextInput value={name} />
            ) : (
              <TextInput value={name} onValueChange={setName} placeholder="Plant C" />
            )}
          </Field>
          <Field
            label="Alias"
            required
            {...(errors["alias"] === undefined
              ? { help: "Used in sign-in links. It cannot be changed later." }
              : { error: errors["alias"] })}
          >
            {aliasLocked ? (
              <TextInput value={alias} />
            ) : (
              <TextInput value={alias} onValueChange={setAlias} placeholder="plant-c" />
            )}
          </Field>
          <Field
            label="Email domains"
            required
            {...(errors["domains"] === undefined
              ? { help: "New accounts in this tenant must use one of them. Separate with commas." }
              : { error: errors["domains"] })}
          >
            {locked ? (
              <TextInput value={domains} />
            ) : (
              <TextInput value={domains} onValueChange={setDomains} placeholder="example.com" />
            )}
          </Field>
          <Field label="First admin's email" required {...fieldError("email")}>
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
        </div>
      )}
    </Dialog>
  );
}
