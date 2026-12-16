import { Button, DataTable, Icon, Notice, type Column } from "@humanagi/design-system";
import { Landmark, Plus } from "lucide-react";
import { useState } from "react";
import { ShellPage } from "../../shell/states/states";
import { ApiError } from "../people-api";
import { CreateTenantDialog } from "./CreateTenantDialog";
import { InviteTenantAdminDialog } from "./InviteTenantAdminDialog";
import { formatTime, RECOVER_REASON, TENANT_STATUS, tenantRefusalText } from "./labels";
import { useTenants, type TenantSummary } from "./tenants-api";

/** A tenant's status: neutral tokens, with icon and word (rule 22). */
export function TenantStatus({ tenant }: { tenant: TenantSummary }) {
  const { icon, word } = TENANT_STATUS[tenant.status];
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="inline-flex h-6 items-center gap-1 rounded-sm border border-hf-subtle bg-hf-raised px-2 text-small font-medium whitespace-nowrap text-hf-primary">
        <span className="text-hf-secondary">
          <Icon icon={icon} />
        </span>
        {word}
      </span>
      {tenant.status === "provisioning" ? (
        <span className="text-small text-hf-muted">
          since <span className="font-data text-data">{formatTime(tenant.createdAt)}</span>
        </span>
      ) : null}
    </span>
  );
}

type Open =
  | { kind: "create" }
  | { kind: "finish"; tenant: TenantSummary }
  | { kind: "invite"; tenant: TenantSummary; reason: string };

/**
 * The super admin's Tenants page (F-39 §7, plan item 36): every tenant, "Create
 * tenant", "Finish setup" for a tenant still being set up, and "Re-invite
 * first admin" for an active tenant awaiting one. After a create timed out it
 * shows a banner: refresh, then recover the first admin's code.
 */
export function TenantsPage() {
  const tenants = useTenants();
  const [open, setOpen] = useState<Open | null>(null);
  /** The alias of a create that timed out (§6). */
  const [timedOut, setTimedOut] = useState<string | null>(null);

  const close = (next: boolean) => {
    if (!next) setOpen(null);
  };
  const recovered = timedOut === null ? undefined : tenants.data?.find((t) => t.alias === timedOut);

  const columns: Column<TenantSummary>[] = [
    { key: "name", header: "Name", cell: (t) => t.name },
    { key: "alias", header: "Alias", cell: (t) => t.alias ?? "", mono: true },
    { key: "domains", header: "Email domains", cell: (t) => t.emailDomains.join(", "), mono: true },
    { key: "status", header: "Status", cell: (t) => <TenantStatus tenant={t} /> },
    {
      key: "created",
      header: "Created",
      cell: (t) => formatTime(t.createdAt),
      mono: true,
      align: "end",
    },
    {
      key: "actions",
      header: "Actions",
      align: "end",
      cell: (t) =>
        t.status === "provisioning" ? (
          <Button size="sm" onClick={() => setOpen({ kind: "finish", tenant: t })}>
            Finish setup
          </Button>
        ) : t.status === "active" && t.awaitingFirstAdmin ? (
          <Button size="sm" onClick={() => setOpen({ kind: "invite", tenant: t, reason: "" })}>
            Re-invite first admin
          </Button>
        ) : null,
    },
  ];

  return (
    <ShellPage title="Tenants">
      <div>
        <Button variant="primary" icon={Plus} onClick={() => setOpen({ kind: "create" })}>
          Create tenant
        </Button>
      </div>
      {timedOut === null ? null : (
        <Notice tone="info" title={`Setup of ${timedOut} did not answer in time`}>
          <span>The setup may still be running. Refresh the list before trying again.</span>
          <span className="flex flex-wrap gap-2">
            <Button size="sm" loading={tenants.isFetching} onClick={() => void tenants.refetch()}>
              Refresh
            </Button>
            {recovered?.status === "active" && recovered.awaitingFirstAdmin ? (
              <Button
                size="sm"
                onClick={() => {
                  setOpen({ kind: "invite", tenant: recovered, reason: RECOVER_REASON });
                  setTimedOut(null);
                }}
              >
                Recover the first admin's code
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => setTimedOut(null)}>
              Dismiss
            </Button>
          </span>
        </Notice>
      )}
      <DataTable
        columns={columns}
        rows={tenants.data ?? []}
        getRowId={(t) => t.tenantId}
        loading={tenants.isPending}
        empty={{
          icon: Landmark,
          title: "No tenants yet",
          description: "Create a tenant to give a customer access.",
        }}
        {...(tenants.error === null
          ? {}
          : {
              error: {
                title: "Tenants could not be loaded",
                detail: tenantRefusalText(tenants.error),
                ...(tenants.error instanceof ApiError && tenants.error.requestId !== undefined
                  ? { requestId: tenants.error.requestId }
                  : {}),
              },
            })}
      />
      {open?.kind === "create" ? (
        <CreateTenantDialog
          open
          onOpenChange={close}
          onTimeout={(alias) => {
            setOpen(null);
            setTimedOut(alias);
          }}
        />
      ) : null}
      {open?.kind === "finish" ? (
        <CreateTenantDialog
          resume={open.tenant}
          open
          onOpenChange={close}
          onTimeout={(alias) => {
            setOpen(null);
            setTimedOut(alias);
          }}
        />
      ) : null}
      {open?.kind === "invite" ? (
        <InviteTenantAdminDialog
          tenant={open.tenant}
          initialReason={open.reason}
          open
          onOpenChange={close}
        />
      ) : null}
    </ShellPage>
  );
}
