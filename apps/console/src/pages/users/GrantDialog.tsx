import { Button, ConfirmDialog, Dialog, Field, Notice, Select } from "@humanagi/design-system";
import type { TenantRole } from "@humanagi/shared/access";
import { useState } from "react";
import { ApiError, refusalText, type Person, type Site } from "../people-api";
import { ALL_ROLE_OPTIONS, BASIC_ROLE_OPTIONS, ROLE_LABEL } from "./labels";

const ALL = "all";

/**
 * Give a member a role (F-31 §5, §10). A tenant admin gives any role on all
 * sites or one site; a site manager gives a basic role on a site they manage.
 * Making someone who joined with a code a tenant admin first asks, naming the
 * person who invited them (the squatting mitigation, §1 and Risks).
 */
export function GrantDialog({
  person,
  mode,
  sites,
  open,
  onOpenChange,
  onGrant,
}: {
  person: Person;
  mode: "admin" | "site";
  sites: Site[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onGrant: (role: TenantRole, siteId: string | null) => Promise<void>;
}) {
  const [role, setRole] = useState<string | null>(null);
  const [site, setSite] = useState<string | null>(mode === "admin" ? ALL : (sites[0]?.id ?? null));
  const [failure, setFailure] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const grant = async () => {
    if (role === null || site === null) return;
    setSaving(true);
    setFailure(null);
    try {
      await onGrant(role as TenantRole, role === "tenant_admin" || site === ALL ? null : site);
      onOpenChange(false);
    } catch (err) {
      setFailure(err);
    } finally {
      setSaving(false);
    }
  };
  const submit = () => {
    if (role === "tenant_admin" && person.joinedWithCode) setConfirming(true);
    else void grant();
  };

  const siteOptions = [
    ...(mode === "admin" ? [{ value: ALL, label: "All sites, including future sites" }] : []),
    ...sites.map((s) => ({ value: s.id, label: s.name })),
  ];
  const inviter = person.invitedBy?.name ?? "a former member";
  return (
    <>
      <Dialog
        open={open && !confirming}
        onOpenChange={onOpenChange}
        dismissible={!saving}
        title={`Add a role for ${person.name}`}
        footer={
          <>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant="primary" loading={saving} onClick={submit}>
              Add role
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {failure === null ? null : (
            <Notice
              tone="error"
              title="Role not added"
              {...(failure instanceof ApiError && failure.requestId !== undefined
                ? { requestId: failure.requestId }
                : {})}
            >
              {refusalText(failure)}
            </Notice>
          )}
          <Field label="Role" required>
            <Select
              options={mode === "admin" ? ALL_ROLE_OPTIONS : BASIC_ROLE_OPTIONS}
              value={role}
              onValueChange={setRole}
              placeholder="Choose a role"
            />
          </Field>
          {role === "tenant_admin" ? null : (
            <Field label="Site" required>
              <Select
                options={siteOptions}
                value={site}
                onValueChange={setSite}
                placeholder="Choose a site"
              />
            </Field>
          )}
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Make ${person.name} a ${ROLE_LABEL.tenant_admin.toLowerCase()}?`}
        consequence={`${person.name} joined with a code that ${inviter} sent. Make sure this account belongs to ${person.name} before giving it full control of the tenant.`}
        confirmLabel={`Make ${person.name} a tenant admin`}
        onConfirm={async () => {
          await grant();
        }}
      />
    </>
  );
}
