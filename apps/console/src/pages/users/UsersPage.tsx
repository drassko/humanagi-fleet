import { Button, DataTable, Tag, type Column } from "@humanagi/design-system";
import { canAtSite, canTenantWide } from "@humanagi/shared/access";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UserPlus, Users } from "lucide-react";
import { useMemo, useState } from "react";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi, refusalText, type Person, type Site } from "../people-api";
import { InviteDialog } from "./InviteDialog";
import { grantLabel } from "./labels";
import { PersonActions } from "./PersonActions";

/** Every page of a cursor list. */
async function allPages<T>(
  load: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
) {
  const items: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor);
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    cursor = page.nextCursor;
  }
}

/**
 * A site manager's people: each managed site's list, merged by person (§10).
 * All-sites grants arrive read-only from every site; a grant appears once.
 */
export function mergePeople(lists: Person[][]): Person[] {
  const byId = new Map<string, Person>();
  for (const list of lists) {
    for (const p of list) {
      const seen = byId.get(p.personId);
      if (seen === undefined) {
        byId.set(p.personId, { ...p, grants: [...p.grants] });
        continue;
      }
      for (const g of p.grants) {
        const known = seen.grants.find((x) => x.grantId === g.grantId);
        if (known === undefined) seen.grants.push(g);
        else known.readOnly = known.readOnly && g.readOnly;
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The state tag: an invitation past its expiry shows as Expired. */
export const stateOf = (p: Person, now: Date = new Date()) =>
  p.status === "invited" && p.invitedUntil !== null && new Date(p.invitedUntil) <= now
    ? ("expired" as const)
    : p.status;

/** The Users and roles page (F-31 §10). */
export function UsersPage() {
  const me = useMe();
  const grants = useMemo(() => me.tenant?.grants ?? [], [me]);
  const queryClient = useQueryClient();
  const admin = canTenantWide(grants, "users.manage");
  const [inviting, setInviting] = useState(false);

  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => allPages(peopleApi.sites) });
  const managed: Site[] = admin
    ? (sites.data ?? [])
    : (sites.data ?? []).filter((s) => canAtSite(grants, "users.grant_basic", s.id));
  const people = useQuery({
    queryKey: ["people", admin ? "tenant" : managed.map((s) => s.id).join(",")],
    enabled: admin || sites.isSuccess,
    queryFn: async () =>
      admin
        ? allPages(peopleApi.people)
        : mergePeople(
            await Promise.all(managed.map((s) => allPages((c) => peopleApi.sitePeople(s.id, c)))),
          ),
  });

  const siteNames = new Map((sites.data ?? []).map((s) => [s.id, s.name]));
  const siteName = (id: string) => siteNames.get(id) ?? "Another site";
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["people"] });
  };
  const canInvite = admin || managed.length > 0;
  const myPersonId = me.person.id;

  const columns: Column<Person>[] = [
    { key: "name", header: "Name", cell: (p) => p.name },
    { key: "email", header: "Email", cell: (p) => p.email ?? "", mono: true },
    { key: "state", header: "State", cell: (p) => <Tag state={stateOf(p)} /> },
    {
      key: "access",
      header: "Roles",
      cell: (p) =>
        p.grants.length === 0 ? "No role" : p.grants.map((g) => grantLabel(g, siteName)).join(", "),
    },
    {
      key: "invited",
      header: "Invited by",
      cell: (p) =>
        p.invitedBy === null
          ? ""
          : `${p.invitedBy.name ?? "A former member"}${p.joinedWithCode ? " · joined with a code" : ""}`,
    },
    {
      key: "actions",
      header: "Actions",
      align: "end",
      width: "5rem",
      cell: (p) => (
        <PersonActions
          person={p}
          mode={admin ? "admin" : "site"}
          myGrants={grants}
          myPersonId={myPersonId}
          sites={managed}
          siteName={siteName}
          onChanged={refresh}
        />
      ),
    },
  ];

  const error = people.error ?? sites.error;
  return (
    <ShellPage title="Users and roles">
      {canInvite ? (
        <div>
          <Button variant="primary" icon={UserPlus} onClick={() => setInviting(true)}>
            Invite a person
          </Button>
        </div>
      ) : null}
      <DataTable
        columns={columns}
        rows={people.data ?? []}
        getRowId={(p) => p.personId}
        loading={people.isPending}
        empty={{
          icon: Users,
          title: "No people yet",
          description: "Invite people to give them access to this tenant.",
        }}
        {...(error === null
          ? {}
          : {
              error: {
                title: "People could not be loaded",
                detail: refusalText(error),
                ...(error instanceof ApiError && error.requestId !== undefined
                  ? { requestId: error.requestId }
                  : {}),
              },
            })}
      />
      {inviting ? (
        <InviteDialog
          mode={admin ? "admin" : "site"}
          sites={managed}
          open
          onOpenChange={setInviting}
          onDone={refresh}
        />
      ) : null}
    </ShellPage>
  );
}
