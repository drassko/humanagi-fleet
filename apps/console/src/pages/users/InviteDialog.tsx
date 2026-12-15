import {
  Button,
  Combobox,
  Dialog,
  Field,
  Notice,
  Select,
  TextInput,
} from "@humanagi/design-system";
import { isBasicRole, type TenantRole } from "@humanagi/shared/access";
import { useState } from "react";
import { ApiError, peopleApi, refusalText, type Invitation, type Site } from "../people-api";
import { InvitationResult, SEND_SEPARATELY } from "./InvitationResult";
import { ALL_ROLE_OPTIONS, BASIC_ROLE_OPTIONS } from "./labels";

type Outcome = { kind: "invitation"; invitation: Invitation } | { kind: "granted" };

/**
 * Invite a person (F-31 §4, §10). A tenant admin chooses any role on all sites
 * or chosen sites; a site manager chooses a basic role on one of their sites.
 * The invitation ID is kept across a Retry, so a retry resumes the same
 * invitation.
 */
export function InviteDialog({
  mode,
  sites,
  open,
  onOpenChange,
  onDone,
}: {
  mode: "admin" | "site";
  /** The sites the inviter may choose: every site (admin) or the sites they manage. */
  sites: Site[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const [invitationId, setInvitationId] = useState(() => crypto.randomUUID());
  const [email, setEmail] = useState("");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [role, setRole] = useState<string | null>(null);
  const [scope, setScope] = useState<string[] | "all">(mode === "admin" ? "all" : []);
  const [site, setSite] = useState<string | null>(
    sites.length === 1 ? (sites[0]?.id ?? null) : null,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const close = (next: boolean) => {
    onOpenChange(next);
    if (!next && outcome !== null) onDone();
  };

  const send = async () => {
    const next: Record<string, string> = {};
    if (!/^[^\s@]+@[^\s@]+$/.test(email.trim()))
      next["email"] = "Enter an email address, such as name@example.com.";
    if (firstName.trim() === "") next["firstName"] = "Enter the first name.";
    if (lastName.trim() === "") next["lastName"] = "Enter the last name.";
    if (role === null) next["role"] = "Choose a role.";
    if (mode === "site" && site === null) next["site"] = "Choose a site.";
    if (mode === "admin" && role !== "tenant_admin" && Array.isArray(scope) && scope.length === 0)
      next["scope"] = "Choose sites, or all sites.";
    setErrors(next);
    if (Object.keys(next).length > 0 || role === null) return;
    setSending(true);
    setFailure(null);
    const person = {
      invitationId,
      email: email.trim(),
      firstName: firstName.trim(),
      lastName: lastName.trim(),
    };
    try {
      if (mode === "site" && site !== null) {
        const answer = await peopleApi.inviteAtSite(site, {
          ...person,
          roles: [role as TenantRole],
        });
        setOutcome(
          "link" in answer ? { kind: "invitation", invitation: answer } : { kind: "granted" },
        );
      } else {
        const r = role as TenantRole;
        const grants =
          r === "tenant_admin" || scope === "all"
            ? [{ role: r, siteId: null }]
            : scope.map((siteId) => ({ role: r, siteId }));
        setOutcome({
          kind: "invitation",
          invitation: await peopleApi.invite({ ...person, grants }),
        });
      }
    } catch (err) {
      setFailure(err);
      // A refusal is final for this invitation; a failure to reach the service is retried as is.
      if (!(err instanceof ApiError && err.type === "service-unavailable"))
        setInvitationId(crypto.randomUUID());
    } finally {
      setSending(false);
    }
  };

  const siteOptions = sites.map((s) => ({ value: s.id, label: s.name }));
  return (
    <Dialog
      open={open}
      onOpenChange={close}
      dismissible={outcome !== null || (email === "" && !sending)}
      title={
        outcome === null
          ? "Invite a person"
          : outcome.kind === "granted"
            ? "Role added"
            : `Invitation for ${firstName.trim() || email.trim()} created`
      }
      {...(outcome?.kind === "invitation" ? { description: SEND_SEPARATELY } : {})}
      footer={
        outcome === null ? (
          <>
            <Button onClick={() => close(false)}>Cancel</Button>
            <Button variant="primary" loading={sending} onClick={() => void send()}>
              {failure instanceof ApiError && failure.type === "service-unavailable"
                ? "Retry"
                : "Send invitation"}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={() => close(false)}>
            Done
          </Button>
        )
      }
    >
      {outcome?.kind === "invitation" ? (
        <InvitationResult invitation={outcome.invitation} />
      ) : outcome?.kind === "granted" ? (
        <p className="text-body text-hf-primary">
          {email.trim()} is already a member of this tenant; the role was added.
        </p>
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
              {refusalText(failure)}
            </Notice>
          )}
          <Field label="Email" required {...(errors["email"] ? { error: errors["email"] } : {})}>
            <TextInput
              type="email"
              value={email}
              onValueChange={setEmail}
              placeholder="name@example.com"
            />
          </Field>
          <Field
            label="First name"
            required
            {...(errors["firstName"] ? { error: errors["firstName"] } : {})}
          >
            <TextInput value={firstName} onValueChange={setFirstName} />
          </Field>
          <Field
            label="Last name"
            required
            {...(errors["lastName"] ? { error: errors["lastName"] } : {})}
          >
            <TextInput value={lastName} onValueChange={setLastName} />
          </Field>
          <Field label="Role" required {...(errors["role"] ? { error: errors["role"] } : {})}>
            <Select
              options={mode === "admin" ? ALL_ROLE_OPTIONS : BASIC_ROLE_OPTIONS}
              value={role}
              onValueChange={setRole}
              placeholder="Choose a role"
            />
          </Field>
          {mode === "site" ? (
            <Field label="Site" required {...(errors["site"] ? { error: errors["site"] } : {})}>
              <Select
                options={siteOptions}
                value={site}
                onValueChange={setSite}
                placeholder="Choose a site"
              />
            </Field>
          ) : role === "tenant_admin" ? null : (
            <Field
              label="Sites"
              {...(errors["scope"]
                ? { error: errors["scope"] }
                : { help: "The role applies only in these sites." })}
            >
              <Combobox
                multiple
                options={siteOptions}
                allOption={{ label: "All sites, including future sites" }}
                value={scope}
                onValueChange={setScope}
                placeholder="Choose sites"
              />
            </Field>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** Whether a role may be chosen in the site manager's dialog. */
export const siteRoleAllowed = (role: TenantRole) => isBasicRole(role);
