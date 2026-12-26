/**
 * The live map (F-14a Technical Plan §8; key screen 03): a site's current Map
 * with every robot's position and last-hour path, the "Robots on this map"
 * list beside it, and the selected robot's popover. `/live-map?site=…&robot=…`;
 * without `site`, the person's first site by name. Needs `fleet.view` at the
 * site. Live positions need an api with the "positions" feature; without one
 * the map is drawn without robots, with a sentence saying why (CUJ 6).
 */
import { EmptyState, Field, Notice, Select, Tabs } from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Map as MapIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { MapRobot } from "../../map/MapView";
import { LazyMapView } from "../../map/MapView.lazy";
import { OverlayTables } from "../../map/OverlayTables";
import { useLiveMap } from "../../map/use-live-map";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { fleetQueryOptions } from "../fleet/fleet-api";
import { useNow } from "../fleet/use-now";
import { viewOf } from "../fleet/view";
import { peopleApi } from "../people-api";
import { RobotList, type ListRobot } from "./RobotList";
import { RobotPopover } from "./RobotPopover";
import { STATUS_TEXT } from "./words";

// F-14b: History mode is its own chunk, loaded when the switch is used.
const HistoryView = lazy(() =>
  import("./history/HistoryView").then((m) => ({ default: m.HistoryView })),
);

/** How long the re-map notice shows after a re-map (Technical Plan §8). */
export const REMAP_NOTICE_MS = 24 * 60 * 60 * 1000;

const uuid = (v: unknown): string | undefined =>
  typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : undefined;

export function LiveMapPage() {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const search: Record<string, unknown> = useSearch({ strict: false });
  const now = useNow();

  const sitesQuery = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const sites = useMemo(
    () =>
      (sitesQuery.data?.items ?? [])
        .filter((s) => canAtSite(grants, "fleet.view", s.id))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [sitesQuery.data, grants],
  );
  const asked = uuid(search["site"]);
  const site = sites.find((s) => s.id === asked) ?? (asked === undefined ? sites[0] : undefined);
  const siteId = site?.id;

  // Without `site`, open the first site by name.
  useEffect(() => {
    if (asked === undefined && siteId !== undefined) {
      void navigate({ to: "/live-map", search: { site: siteId }, replace: true });
    }
  }, [asked, siteId, navigate]);

  const fleet = useQuery({
    ...fleetQueryOptions(queryClient, siteId ?? ""),
    enabled: siteId !== undefined,
  });
  const robotIds = useMemo(() => (fleet.data?.robots ?? []).map((r) => r.id), [fleet.data]);
  // F-14b: `mode=history` shows History; Live keeps the positions subscription, History turns it off.
  const mode = search["mode"] === "history" ? "history" : "live";
  const live = useLiveMap(siteId, "all", robotIds, { positions: mode === "live" });

  const [selected, setSelected] = useState<string | null>(() => uuid(search["robot"]) ?? null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());

  const rows = (fleet.data?.robots ?? []).map((robot) => {
    const view = viewOf({ robot, offsetMs: fleet.data?.offsetMs ?? 0 }, now);
    const lastSeen =
      robot.lastSeenAt === null ? null : Date.parse(robot.lastSeenAt) - (fleet.data?.offsetMs ?? 0);
    return { robot, view, lastSeen };
  });
  const listRobots: ListRobot[] = rows.map(({ robot, view, lastSeen }) => ({
    id: robot.id,
    name: robot.name,
    status: view.status,
    batteryPercent: robot.batteryPercent,
    lastSeenAt: lastSeen,
    track: live.tracks.get(robot.id),
  }));
  const mapRobots: MapRobot[] = live.positionsAvailable
    ? rows
        .filter(({ robot }) => !hidden.has(robot.id))
        .map(({ robot, view }) => ({
          id: robot.id,
          name: robot.name,
          status: view.status,
          offline: !view.online,
          error: robot.errorId !== null,
        }))
    : [];

  const selectedRow = rows.find((r) => r.robot.id === selected);
  const selectedLatest = selected === null ? null : (live.tracks.get(selected)?.latest ?? null);
  const popover =
    selectedRow !== undefined &&
    selectedLatest !== null &&
    selectedLatest.onMap &&
    site !== undefined ? (
      <RobotPopover
        robotId={selectedRow.robot.id}
        name={selectedRow.robot.name}
        status={selectedRow.view.status}
        latest={selectedLatest}
        place={live.placeText(selectedLatest)}
        lastSeenAt={selectedRow.lastSeen}
        now={now}
        timeZone={site.timezone}
        versionGiven={live.versionGiven.get(selectedRow.robot.id) ?? null}
      />
    ) : undefined;

  const remapClock =
    live.remappedAt !== null && now - live.remappedAt < REMAP_NOTICE_MS && site !== undefined
      ? new Intl.DateTimeFormat("en-GB", {
          timeZone: site.timezone,
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }).format(new Date(live.remappedAt))
      : null;

  return (
    <ShellPage title="Live map">
      <div className="flex flex-wrap items-end gap-4">
        <div className="min-w-64 max-w-sm">
          <Field label="Site">
            <Select
              options={sites.map((s) => ({ value: s.id, label: s.name }))}
              value={siteId ?? null}
              onValueChange={(id) => {
                setSelected(null);
                setHidden(new Set());
                void navigate({ to: "/live-map", search: { site: id } });
              }}
              placeholder="Choose a site"
            />
          </Field>
        </div>
        <Tabs
          items={[
            { id: "live", label: "Live" },
            { id: "history", label: "History" },
          ]}
          value={mode}
          onValueChange={(id) => {
            setSelected(null);
            void navigate({
              to: "/live-map",
              search:
                id === "history" && siteId !== undefined
                  ? { site: siteId, mode: "history" }
                  : { site: siteId },
            });
          }}
        />
        {mode === "live" && live.mapLabel !== null ? (
          <span className="font-data text-data text-hf-primary">{live.mapLabel}</span>
        ) : null}
        {siteId !== undefined && mode === "live" ? (
          <span role="status" className="text-small text-hf-secondary">
            {STATUS_TEXT[live.status]}
          </span>
        ) : null}
      </div>

      {mode === "live" && remapClock !== null ? (
        <Notice tone="info" title={`Site re-mapped at ${remapClock}`}>
          Robots that don&apos;t report their map are assumed to be on the new map.
        </Notice>
      ) : null}

      {sitesQuery.isPending ? null : site === undefined ? (
        <Notice tone="info" title="Site not found">
          This site doesn&apos;t exist, or its robots aren&apos;t yours to see.
        </Notice>
      ) : live.maps !== undefined && live.mapId === null ? (
        <EmptyState
          icon={MapIcon}
          title="No map yet"
          description="Import the robot's map on the Maps page to see its robots here."
          {...(canAtSite(grants, "maps.manage", site.id)
            ? {
                action: {
                  children: "Open Maps",
                  variant: "secondary" as const,
                  onClick: () =>
                    void navigate({ to: "/maps/$siteId", params: { siteId: site.id } }),
                },
              }
            : {})}
        />
      ) : mode === "history" && live.mapId !== null ? (
        <Suspense fallback={<p className="text-body text-hf-secondary">Loading history…</p>}>
          <HistoryView
            site={site}
            robots={(fleet.data?.robots ?? []).map((r) => ({ id: r.id, name: r.name }))}
            search={search}
            now={now}
          />
        </Suspense>
      ) : live.mapId !== null ? (
        <div className="flex flex-col gap-6">
          {live.gridState === "pending" || live.gridState === "failed" ? (
            <p className="text-small text-hf-secondary">
              {live.gridState === "pending"
                ? "The map's grid is still being prepared: the route graph and robots are drawn over a plain background."
                : "The map's grid could not be loaded: the route graph and robots are drawn over a plain background."}
            </p>
          ) : null}
          <div className="flex h-[32rem] min-h-80">
            <Suspense fallback={<p className="text-body text-hf-secondary">Loading the map…</p>}>
              <LazyMapView
                label={`Live map of ${site.name}`}
                grid={live.grid}
                graph={live.graph}
                tracks={live.tracks}
                robots={mapRobots}
                selected={selected}
                onSelect={setSelected}
                focus={uuid(search["robot"]) ?? null}
                overlay={live.overlay}
                {...(popover !== undefined ? { popover } : {})}
              />
            </Suspense>
          </div>
          {live.overlay === null ? null : <OverlayTables overlay={live.overlay} />}
          <RobotList
            robots={listRobots}
            hidden={hidden}
            onShow={(id, shown) =>
              setHidden((h) => {
                const next = new Set(h);
                if (shown) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            selected={selected}
            onSelect={setSelected}
            positionsAvailable={live.positionsAvailable}
            labels={live.labels}
            now={now}
            timeZone={site.timezone}
          />
        </div>
      ) : null}
    </ShellPage>
  );
}
