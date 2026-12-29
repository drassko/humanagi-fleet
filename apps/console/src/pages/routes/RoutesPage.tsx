import {
  Button,
  DataTable,
  Field,
  Icon,
  Notice,
  Select,
  TextInput,
  type Column,
} from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import type { RouteValidity } from "@humanagi/shared/routes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  Ban,
  Check,
  Hourglass,
  MapPinOff,
  Plus,
  Replace,
  Route as RouteIcon,
  RotateCcw,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useWatchSites } from "../../shell/LiveProvider";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi } from "../people-api";
import { lengthText, routesApi, timeText, VALIDITY_WORDS, type RouteListItem } from "./routes-api";

/** While any route is still being checked, the list asks again every 10 s (TP §7). */
export const CHECKING_POLL_MS = 10_000;

export const routesKey = (siteId: string) => ["routes", siteId] as const;

const VALIDITY_ICONS: Record<RouteValidity["state"], LucideIcon> = {
  valid: Check,
  needs_replan: RotateCcw,
  evaluating: Hourglass,
  map_replaced: Replace,
  tables_unavailable: Ban,
  no_map: MapPinOff,
};

/**
 * A validity state as an icon and a word (TP §7): neutral tones only, never a
 * reserved status colour, never colour alone.
 */
export function ValidityTag({ validity }: { validity: RouteValidity | null }) {
  if (validity === null) return <span className="text-small text-hf-muted">Not published</span>;
  return (
    <span className="inline-flex h-6 items-center gap-1 rounded-sm border border-hf-subtle bg-hf-raised px-2 text-small font-medium whitespace-nowrap text-hf-primary">
      <span className="text-hf-secondary">
        <Icon icon={VALIDITY_ICONS[validity.state]} />
      </span>
      {VALIDITY_WORDS[validity.state]}
    </span>
  );
}

/**
 * The Routes page (F-17a TP §7): `/routes` picks a site, `/routes/$siteId` lists
 * its routes with each latest version's validity on the current map. Route
 * editors create routes; people who may plan but not edit try a plan. What a
 * person may not do is hidden, not disabled.
 */
export function RoutesPage() {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const navigate = useNavigate();
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const sitesQuery = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const sites = (sitesQuery.data?.items ?? []).filter((s) => canAtSite(grants, "fleet.view", s.id));
  const siteId = params["siteId"] ?? null;
  const site = sites.find((s) => s.id === siteId) ?? null;

  return (
    <ShellPage title="Routes">
      <div className="min-w-64 max-w-sm">
        <Field label="Site">
          <Select
            options={sites.map((s) => ({ value: s.id, label: s.name }))}
            value={site?.id ?? null}
            onValueChange={(id) => void navigate({ to: `/routes/${id}` })}
            placeholder="Choose a site"
          />
        </Field>
      </div>
      {site !== null ? <SiteRoutes siteId={site.id} /> : null}
    </ShellPage>
  );
}

function SiteRoutes({ siteId }: { siteId: string }) {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const canEdit = canAtSite(grants, "routes.edit", siteId);
  const canPlan = canAtSite(grants, "routes.plan", siteId);
  const navigate = useNavigate();
  const client = useQueryClient();
  useWatchSites([siteId]);
  const routes = useQuery({
    queryKey: routesKey(siteId),
    queryFn: () => routesApi.list(siteId),
    refetchInterval: (q) =>
      (q.state.data?.items ?? []).some((r) => r.validity?.state === "evaluating")
        ? CHECKING_POLL_MS
        : false,
  });
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => setProblem(null), [siteId]);

  const create = async () => {
    setProblem(null);
    try {
      const created = await routesApi.create(siteId, name);
      await client.invalidateQueries({ queryKey: routesKey(siteId) });
      void navigate({ to: `/routes/${siteId}/${created.id}` });
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.type === "route-name-taken"
          ? "Another route at this site has that name."
          : "The route could not be created. Try again.",
      );
    }
  };

  const columns: Column<RouteListItem>[] = [
    {
      key: "name",
      header: "Route",
      cell: (r) => (
        <Link
          className="text-hf-accent underline-offset-2 hover:underline"
          to={`/routes/${siteId}/${r.id}`}
        >
          {r.name}
        </Link>
      ),
    },
    {
      key: "version",
      header: "Version",
      cell: (r) => (r.latestVersion === null ? "—" : `r${r.latestVersion.number}`),
      mono: true,
      align: "end",
      width: "6rem",
    },
    {
      key: "length",
      header: "Length",
      cell: (r) => lengthText(r.latestVersion?.lengthM ?? null),
      mono: true,
      align: "end",
    },
    {
      key: "time",
      header: "Travel time",
      cell: (r) => timeText(r.validity?.timeS ?? r.latestVersion?.timeS ?? null),
      mono: true,
      align: "end",
    },
    {
      key: "validity",
      header: "On the current map",
      cell: (r) => <ValidityTag validity={r.validity} />,
    },
    {
      key: "holder",
      header: "Being edited by",
      cell: (r) => (r.holder === null ? "—" : (r.holder.name ?? "Someone")),
    },
  ];

  return (
    <section aria-label="Routes" className="flex flex-col gap-4">
      {canEdit ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() === "" || creating) return;
            setCreating(true);
            void create().finally(() => setCreating(false));
          }}
        >
          <div className="min-w-64">
            <Field label="New route name">
              <TextInput value={name} onValueChange={setName} />
            </Field>
          </div>
          <Button
            type="submit"
            variant="primary"
            icon={Plus}
            loading={creating}
            {...(name.trim() === "" ? { disabledReason: "Name the route first" } : {})}
          >
            New route
          </Button>
        </form>
      ) : canPlan ? (
        <div>
          <Button icon={RouteIcon} onClick={() => void navigate({ to: `/routes/${siteId}/new` })}>
            Try a plan
          </Button>
        </div>
      ) : null}
      {problem !== null ? <Notice tone="error" title={problem} /> : null}
      <DataTable
        columns={columns}
        rows={routes.data?.items ?? []}
        getRowId={(r) => r.id}
        empty={{ icon: RouteIcon, title: "No routes yet" }}
      />
    </section>
  );
}
