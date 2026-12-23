/**
 * Screen 01, the fleet overview (F-10, Technical Plan §7): every robot on
 * every site where the person may view the fleet, sorted by who needs them.
 * Cards render from their own rows (fleet-api.ts) and live events refresh
 * them one robot at a time; the fleet re-read every 20 s keeps leases fresh.
 * Panels whose data belongs to later items show their empty states (§9).
 */
import {
  DataTable,
  EmptyState,
  Field,
  KpiTile,
  Notice,
  RobotCard,
  Select,
  StatusChip,
  Tabs,
  Telemetry,
  type Column,
} from "@humanagi/design-system";
import { useQueries } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bot, CalendarClock, LayoutGrid, List, Siren } from "lucide-react";
import { useState } from "react";
import { useLiveStatus, useWatchSites } from "../../shell/LiveProvider";
import { PageHeading } from "../../shell/states/PageHeading";
import { attentionOrder, needsAttention } from "./attention";
import { fleetRobotQueryOptions, useFleet } from "./fleet-api";
import { useNow } from "./use-now";
import { roleText, viewOf, type RobotView } from "./view";

/** The socket watches at most this many sites per session (F-09); the re-read covers the rest. */
export const MAX_WATCHED_SITES = 50;

type Tab = "all" | "attention" | "inspection" | "guide";
type Layout = "grid" | "list";

const WORKING = new Set(["inspecting", "guiding", "navigating"]);

/** "Plant North", "Plant North and HQ", "A, B and C". */
function namesText(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1] ?? ""}`;
}

const EMPTY = {
  alarms: "No alarm data yet. Alarms appear once inspections are analysed.",
  missions: "No missions yet. Scheduled and dispatched missions appear here.",
  inspections: "No inspections yet.",
} as const;

export function FleetPage() {
  const [site, setSite] = useState<string>("all");
  const [tab, setTab] = useState<Tab>("all");
  const [layout, setLayout] = useState<Layout>("grid");
  const fleet = useFleet(site);
  const live = useLiveStatus();
  const now = useNow();

  const sites = fleet.data?.sites ?? [];
  const watched = sites.slice(0, MAX_WATCHED_SITES).map((s) => s.id);
  useWatchSites(site === "all" ? watched : [site]);

  // Each robot's own row, which live events refresh one at a time.
  const ids = fleet.data?.robots.map((r) => r.id) ?? [];
  // Each robot's own row, which live events refresh one at a time; the fleet
  // query's 20 s re-read refills them all.
  const rows = useQueries({ queries: ids.map((id) => fleetRobotQueryOptions(id)) });
  const views: RobotView[] = rows.flatMap((q) =>
    q.data === undefined || q.data === null ? [] : [viewOf(q.data, now)],
  );
  const ordered = attentionOrder(views.map((v) => ({ ...v, name: v.robot.name })));
  const shown = ordered.filter((v) =>
    tab === "attention"
      ? needsAttention(v)
      : tab === "inspection"
        ? v.robot.role === "inspection"
        : tab === "guide"
          ? v.robot.role === "guide"
          : true,
  );
  const counts = {
    all: views.length,
    attention: views.filter((v) => needsAttention({ ...v, name: v.robot.name })).length,
    inspection: views.filter((v) => v.robot.role === "inspection").length,
    guide: views.filter((v) => v.robot.role === "guide").length,
  };
  const working = views.filter((v) => WORKING.has(v.status)).length;
  const charging = views.filter((v) => v.status === "charging").length;
  const offline = views.filter((v) => v.status === "offline").length;
  const siteNames =
    site === "all"
      ? sites.map((s) => s.name)
      : sites.filter((s) => s.id === site).map((s) => s.name);

  const columns: Column<RobotView>[] = [
    {
      key: "name",
      header: "Robot",
      cell: (v) => (
        <Link to={`/fleet/${v.robot.id}`} className="text-hf-accent">
          {v.robot.name}
        </Link>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (v) => (
        <StatusChip
          status={v.status}
          {...(v.lastSeen !== undefined ? { lastSeen: v.lastSeen } : {})}
        />
      ),
    },
    { key: "role", header: "Role", cell: (v) => roleText(v.robot.role) },
    { key: "task", header: "Task", cell: (v) => v.task },
    {
      key: "telemetry",
      header: "Battery and signal",
      cell: (v) => (
        <Telemetry
          batteryPercent={v.online ? v.robot.batteryPercent : null}
          signalPercent={v.robot.link.signalPercent}
          offline={!v.online}
        />
      ),
    },
    { key: "alert", header: "Alert", cell: (v) => v.alert?.text ?? "" },
    { key: "updated", header: "Updated", cell: (v) => v.updated ?? "" },
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex flex-1 flex-col">
          <PageHeading display>Fleet</PageHeading>
          {fleet.data !== undefined ? (
            <span className="text-body text-hf-secondary">
              {views.length} {views.length === 1 ? "robot" : "robots"} · {namesText(siteNames)} ·{" "}
              {live === "live" ? "live" : "live updates paused"}
            </span>
          ) : null}
        </div>
        <div className="w-56">
          <Field label="Site">
            <Select
              options={[
                { value: "all", label: `All sites · ${sites.length}` },
                ...sites.map((s) => ({ value: s.id, label: s.name })),
              ]}
              value={site}
              onValueChange={setSite}
            />
          </Field>
        </div>
        {/* F-14a: the live map of the site shown, or of the person's first site. */}
        <Link
          to="/live-map"
          {...(site === "all" ? {} : { search: { site } })}
          className="pb-2 text-body text-hf-accent"
        >
          Live map
        </Link>
      </div>

      {live === "paused" ? (
        <Notice tone="info" title="Live updates paused">
          Robot status still refreshes every 20 s; live updates resume on their own.
        </Notice>
      ) : null}
      {fleet.data?.truncated === true ? (
        <Notice tone="info" title="Showing the first 1,000 robots">
          Choose a site to see the rest.
        </Notice>
      ) : null}
      {site === "all" && sites.length > MAX_WATCHED_SITES ? (
        <Notice tone="info" title={`Live updates for the first ${MAX_WATCHED_SITES} sites`}>
          Robots on the other sites refresh every 20 s.
        </Notice>
      ) : null}
      {fleet.error !== null ? (
        <Notice tone="error" title="The fleet could not be loaded">
          It is read again every 20 s.
        </Notice>
      ) : null}

      <div className="grid grid-cols-[repeat(auto-fit,minmax(13.75rem,1fr))] gap-4">
        <KpiTile
          label="Robots working"
          value={fleet.data === undefined ? null : working}
          unit={`/ ${views.length}`}
          delta={`${charging} charging · ${offline} offline`}
        />
        <KpiTile label="Open alarms" value={null} emptyText={EMPTY.alarms} />
        <KpiTile label="Missions today" value={null} emptyText={EMPTY.missions} />
        <KpiTile label="POIs inspected today" value={null} emptyText={EMPTY.inspections} />
      </div>

      <div className="flex flex-wrap items-start gap-6">
        <section className="flex min-w-0 flex-[999_1_40rem] flex-col gap-4" aria-label="Robots">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex-1">
              <Tabs
                items={[
                  { id: "all", label: "All", count: counts.all },
                  { id: "attention", label: "Needs attention", count: counts.attention },
                  { id: "inspection", label: "Inspection", count: counts.inspection },
                  { id: "guide", label: "Meet & Greet", count: counts.guide },
                ]}
                value={tab}
                onValueChange={(id) => setTab(id as Tab)}
              />
            </div>
            <div
              className="inline-flex overflow-hidden rounded-md border border-hf-control"
              role="group"
              aria-label="Layout"
            >
              {(
                [
                  ["grid", "Grid", LayoutGrid],
                  ["list", "List", List],
                ] as const
              ).map(([id, label, Glyph]) => (
                <button
                  key={id}
                  type="button"
                  aria-label={`${label} view`}
                  aria-pressed={layout === id}
                  onClick={() => setLayout(id)}
                  className={`inline-flex h-control-sm items-center px-3 ${
                    layout === id ? "bg-hf-accent-soft text-hf-primary" : "text-hf-secondary"
                  }`}
                >
                  <Glyph size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>

          {fleet.data !== undefined && views.length === 0 ? (
            <EmptyState
              icon={Bot}
              title="No robots yet"
              description="Robots appear here once they are registered on your sites."
            />
          ) : layout === "grid" ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(16.25rem,1fr))] gap-4">
              {shown.map((v) => (
                <RobotCard
                  key={v.robot.id}
                  href={`/fleet/${v.robot.id}`}
                  renderLink={({ href, className, children }) => (
                    <Link to={href} className={className}>
                      {children}
                    </Link>
                  )}
                  name={v.robot.name}
                  modelCode={v.robot.model.code}
                  subtitle={`${v.robot.model.name} · ${roleText(v.robot.role)}`}
                  status={v.status}
                  {...(v.lastSeen !== undefined ? { lastSeen: v.lastSeen } : {})}
                  task={v.task}
                  {...(v.status !== "offline" && v.robot.runId !== null && v.robot.progress !== null
                    ? { progress: v.robot.progress }
                    : {})}
                  batteryPercent={v.robot.batteryPercent}
                  {...(v.robot.charging !== null ? { charging: v.robot.charging } : {})}
                  signalPercent={v.robot.link.signalPercent}
                  {...(v.updated !== undefined ? { updated: v.updated } : {})}
                  {...(v.alert !== undefined ? { alert: v.alert } : {})}
                />
              ))}
            </div>
          ) : (
            <DataTable
              columns={columns}
              rows={shown}
              getRowId={(v) => v.robot.id}
              loading={fleet.isPending}
              empty={{ icon: Bot, title: "No robots in this view" }}
            />
          )}
        </section>

        <aside className="flex min-w-0 flex-[1_1_18rem] flex-col gap-4">
          <section className="flex flex-col gap-3 rounded-lg border border-hf-subtle bg-hf-surface p-4">
            <h2 className="text-h2">Open alarms</h2>
            <EmptyState
              icon={Siren}
              title="No alarm data yet"
              description="Alarms appear once inspections are analysed."
            />
          </section>
          <section className="flex flex-col gap-3 rounded-lg border border-hf-subtle bg-hf-surface p-4">
            <h2 className="text-h2">Upcoming missions</h2>
            <EmptyState
              icon={CalendarClock}
              title="No missions yet"
              description="Scheduled and dispatched missions appear here."
            />
          </section>
        </aside>
      </div>
    </div>
  );
}
