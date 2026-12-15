import {
  Button,
  ConfirmDialog,
  DataTable,
  Menu,
  type Column,
  type MenuItem,
} from "@humanagi/design-system";
import { canAtSite, canTenantWide } from "@humanagi/shared/access";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, Plus } from "lucide-react";
import { useState } from "react";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi, refreshOnForbidden, refusalText, type Site } from "../people-api";
import { SiteDialog } from "./SiteDialog";

/** The Sites page (F-31 §10): create and delete for tenant admins, edit per site. */
export function SitesPage() {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const queryClient = useQueryClient();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const sites = useQuery({
    queryKey: ["sites", cursor ?? null],
    queryFn: () => peopleApi.sites(cursor),
  });
  const [editing, setEditing] = useState<Site | "new" | null>(null);
  const [deleting, setDeleting] = useState<Site | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sites"] });
  const onError = (err: unknown) => refreshOnForbidden(err, queryClient);
  const save = useMutation({
    mutationFn: async (v: {
      site: Site | null;
      values: { name: string; timezone: string; address: string | null };
    }) =>
      v.site === null
        ? peopleApi.createSite({
            name: v.values.name,
            timezone: v.values.timezone,
            ...(v.values.address === null ? {} : { address: v.values.address }),
          })
        : peopleApi.updateSite(v.site.id, v.values),
    onSuccess: refresh,
    onError,
  });
  const remove = useMutation({
    mutationFn: (site: Site) => peopleApi.deleteSite(site.id),
    onSuccess: refresh,
    onError,
  });

  const canCreate = canTenantWide(grants, "sites.create");
  const canDelete = canTenantWide(grants, "sites.delete");
  const actions = (site: Site): MenuItem[] => {
    const items: MenuItem[] = [];
    if (canAtSite(grants, "sites.edit", site.id))
      items.push({
        type: "action",
        id: "edit",
        label: "Edit site",
        onSelect: () => setEditing(site),
      });
    if (canDelete)
      items.push({
        type: "action",
        id: "delete",
        label: "Delete site",
        tone: "danger",
        onSelect: () => setDeleting(site),
      });
    return items;
  };

  const columns: Column<Site>[] = [
    { key: "name", header: "Name", cell: (s) => s.name },
    { key: "timezone", header: "Timezone", cell: (s) => s.timezone, mono: true },
    { key: "address", header: "Address", cell: (s) => s.address ?? "" },
    {
      key: "actions",
      header: "Actions",
      align: "end",
      width: "5rem",
      cell: (s) => {
        const items = actions(s);
        return items.length === 0 ? null : <Menu label={`Actions for ${s.name}`} items={items} />;
      },
    },
  ];

  const error = sites.error;
  return (
    <ShellPage title="Sites">
      {canCreate ? (
        <div>
          <Button variant="primary" icon={Plus} onClick={() => setEditing("new")}>
            Add a site
          </Button>
        </div>
      ) : null}
      <DataTable
        columns={columns}
        rows={sites.data?.items ?? []}
        getRowId={(s) => s.id}
        loading={sites.isPending}
        empty={{
          icon: Building2,
          title: "No sites yet",
          description: canCreate
            ? "Add a site to place robots, maps and people in it."
            : "Sites you have a role in appear here.",
        }}
        {...(error === null
          ? {}
          : {
              error: {
                title: "Sites could not be loaded",
                detail: refusalText(error),
                ...(error instanceof ApiError && error.requestId !== undefined
                  ? { requestId: error.requestId }
                  : {}),
              },
            })}
        pagination={{
          hasPrevious: cursors.length > 1,
          hasNext: sites.data?.nextCursor != null,
          onPrevious: () => setCursors((c) => c.slice(0, -1)),
          onNext: () =>
            setCursors((c) => (sites.data?.nextCursor == null ? c : [...c, sites.data.nextCursor])),
        }}
      />
      {editing === null ? null : (
        <SiteDialog
          key={editing === "new" ? "new" : editing.id}
          site={editing === "new" ? null : editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
          onSave={async (values) => {
            await save.mutateAsync({ site: editing === "new" ? null : editing, values });
          }}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null);
        }}
        tone="danger"
        title={`Delete ${deleting?.name ?? "the site"}?`}
        consequence="The site is deleted. A site that people still have roles on cannot be deleted; revoke those roles first."
        confirmLabel={`Delete ${deleting?.name ?? "site"}`}
        onConfirm={async () => {
          if (deleting === null) return;
          try {
            await remove.mutateAsync(deleting);
          } catch (err) {
            throw new Error(refusalText(err), { cause: err });
          }
        }}
      />
    </ShellPage>
  );
}
