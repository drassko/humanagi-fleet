import {
  ConfirmDialog,
  Dialog,
  Button,
  Menu,
  Notice,
  type MenuItem,
} from "@humanagi/design-system";
import { canAtSite, canReissueAtSite, type Grant, type TenantRole } from "@humanagi/shared/access";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  ApiError,
  peopleApi,
  refreshOnForbidden,
  refusalText,
  type Invitation,
  type Person,
  type PersonGrant,
  type Site,
} from "../people-api";
import { GrantDialog } from "./GrantDialog";
import { InvitationResult, SEND_SEPARATELY } from "./InvitationResult";
import { grantLabel } from "./labels";

type Confirm =
  { kind: "suspend" | "reactivate" | "remove" } | { kind: "revoke"; grant: PersonGrant };

/**
 * The actions menu of one person (F-31 §5, §10), shown by capability: reissue,
 * add a role, revoke a role, and for tenant admins suspend, reactivate and
 * remove (cancel for an invitation). Nobody acts on themselves.
 */
export function PersonActions({
  person,
  mode,
  myGrants,
  myPersonId,
  sites,
  siteName,
  onChanged,
}: {
  person: Person;
  mode: "admin" | "site";
  myGrants: readonly Grant[];
  myPersonId: string;
  /** The sites the actor may grant on (all for admins, managed ones for site managers). */
  sites: Site[];
  siteName: (id: string) => string;
  onChanged: () => void;
}) {
  const [granting, setGranting] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [reissued, setReissued] = useState<Invitation | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const self = person.personId === myPersonId;
  const queryClient = useQueryClient();

  /** The site route for a site manager's action on a grant of `siteId`. */
  const managedSite = (siteId: string | null) =>
    mode === "site" && siteId !== null && canAtSite(myGrants, "users.grant_basic", siteId)
      ? siteId
      : null;

  const reissue = async () => {
    setFailure(null);
    try {
      const site =
        mode === "admin" ? null : (person.grants.find((g) => g.siteId !== null)?.siteId ?? null);
      setReissued(await peopleApi.reissue(person.membershipId, site));
      onChanged();
    } catch (err) {
      setFailure(err);
    }
  };

  const items: MenuItem[] = [];
  if (person.status === "invited") {
    const mayReissue = mode === "admin" || canReissueAtSite(myGrants, person.grants);
    if (mayReissue)
      items.push({
        type: "action",
        id: "reissue",
        label: "Reissue invitation",
        onSelect: () => void reissue(),
      });
  }
  if (!self && person.status !== "suspended")
    items.push({
      type: "action",
      id: "grant",
      label: "Add a role",
      onSelect: () => setGranting(true),
    });
  for (const g of person.grants) {
    const editable = mode === "admin" ? true : !g.readOnly && managedSite(g.siteId) !== null;
    if (editable && !self)
      items.push({
        type: "action",
        id: `revoke-${g.grantId}`,
        label: `Revoke ${grantLabel(g, siteName)}`,
        onSelect: () => setConfirm({ kind: "revoke", grant: g }),
      });
  }
  if (mode === "admin" && !self) {
    if (person.status === "active")
      items.push({
        type: "action",
        id: "suspend",
        label: "Suspend",
        tone: "danger",
        onSelect: () => setConfirm({ kind: "suspend" }),
      });
    if (person.status === "suspended")
      items.push({
        type: "action",
        id: "reactivate",
        label: "Reactivate",
        onSelect: () => setConfirm({ kind: "reactivate" }),
      });
    items.push({
      type: "action",
      id: "remove",
      label: person.status === "invited" ? "Cancel invitation" : "Remove from tenant",
      tone: "danger",
      onSelect: () => setConfirm({ kind: "remove" }),
    });
  }

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (err) {
      refreshOnForbidden(err, queryClient);
      throw new Error(refusalText(err), { cause: err });
    }
  };
  const confirmText = (c: Confirm) => {
    switch (c.kind) {
      case "suspend":
        return {
          title: `Suspend ${person.name}?`,
          consequence: `${person.name} loses access to this tenant at once; their sessions here end. Their other tenants are not affected.`,
          label: `Suspend ${person.name}`,
          action: () => run(() => peopleApi.suspend(person.personId)),
          danger: true,
        };
      case "reactivate":
        return {
          title: `Reactivate ${person.name}?`,
          consequence: `${person.name}'s roles apply again on their next request.`,
          label: `Reactivate ${person.name}`,
          action: () => run(() => peopleApi.reactivate(person.personId)),
          danger: false,
        };
      case "remove":
        return person.status === "invited"
          ? {
              title: `Cancel the invitation for ${person.name}?`,
              consequence:
                "The link and code stop working. You can invite this person again later.",
              label: "Cancel invitation",
              action: () => run(() => peopleApi.remove(person.personId)),
              danger: true,
            }
          : {
              title: `Remove ${person.name} from this tenant?`,
              consequence: `${person.name} loses access to this tenant and all its roles at once. Their account and other tenants are not affected.`,
              label: `Remove ${person.name}`,
              action: () => run(() => peopleApi.remove(person.personId)),
              danger: true,
            };
      case "revoke":
        return {
          title: `Revoke ${grantLabel(c.grant, siteName)}?`,
          consequence: `${person.name} loses this role on their next request.`,
          label: "Revoke role",
          action: () => run(() => peopleApi.revoke(c.grant, managedSite(c.grant.siteId))),
          danger: true,
        };
    }
  };

  const text = confirm === null ? null : confirmText(confirm);
  return (
    <>
      {items.length === 0 ? null : <Menu label={`Actions for ${person.name}`} items={items} />}
      {granting ? (
        <GrantDialog
          person={person}
          mode={mode}
          sites={sites}
          open
          onOpenChange={setGranting}
          onGrant={async (role: TenantRole, siteId: string | null) => {
            await peopleApi.grant(person.personId, role, siteId, mode === "site");
            onChanged();
          }}
        />
      ) : null}
      {text === null ? null : (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
          tone={text.danger ? "danger" : "default"}
          title={text.title}
          consequence={text.consequence}
          confirmLabel={text.label}
          onConfirm={text.action}
        />
      )}
      <Dialog
        open={reissued !== null || failure !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReissued(null);
            setFailure(null);
          }
        }}
        title={
          reissued === null ? "Invitation not reissued" : `Invitation for ${person.name} reissued`
        }
        {...(reissued === null ? {} : { description: SEND_SEPARATELY })}
        footer={
          <Button variant="primary" onClick={() => (setReissued(null), setFailure(null))}>
            Done
          </Button>
        }
      >
        {reissued !== null ? (
          <InvitationResult invitation={reissued} />
        ) : (
          <Notice
            tone="error"
            title="Invitation not reissued"
            {...(failure instanceof ApiError && failure.requestId !== undefined
              ? { requestId: failure.requestId }
              : {})}
          >
            {refusalText(failure)}
          </Notice>
        )}
      </Dialog>
    </>
  );
}
