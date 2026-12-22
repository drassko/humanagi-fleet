import {
  Button,
  ConfirmDialog,
  DataTable,
  Field,
  fileSizeText,
  Notice,
  Select,
  type Column,
} from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Download, FileUp, Map as MapIcon } from "lucide-react";
import { useState } from "react";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi, refreshOnForbidden, type Site } from "../people-api";
import { GridCanvas } from "./GridCanvas";
import { ImportDialog } from "./ImportDialog";
import {
  mapsApi,
  mapsRefusalText,
  type Finding,
  type MapVersion,
  type MapVersionSummary,
  type SiteMap,
} from "./maps-api";

/** A time in the site's timezone, 24-hour (CLAUDE.md §5.3). */
export function siteTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    dateStyle: "medium",
    timeStyle: "short",
    hourCycle: "h23",
  }).format(new Date(iso));
}

/** Opens a signed download link (the browser saves the file under its own name). */
function openDownload(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * The Maps page (F-13 design §10): `/maps` picks a site, `/maps/$siteId` shows
 * its maps. Every fleet.view holder reads them and exports the pose graph;
 * maps.manage holders also import, export the point cloud and make a version
 * current again. What a person may not do is hidden, not disabled.
 */
export function MapsPage() {
  const me = useMe();
  const grants = me.tenant?.grants ?? [];
  const navigate = useNavigate();
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const sitesQuery = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const sites = (sitesQuery.data?.items ?? []).filter((s) => canAtSite(grants, "fleet.view", s.id));
  const siteId = params["siteId"] ?? null;
  const site = sites.find((s) => s.id === siteId) ?? null;

  return (
    <ShellPage title="Maps">
      <div className="min-w-64 max-w-sm">
        <Field label="Site">
          <Select
            options={sites.map((s) => ({ value: s.id, label: s.name }))}
            value={site?.id ?? null}
            onValueChange={(id) => void navigate({ to: `/maps/${id}` })}
            placeholder="Choose a site"
          />
        </Field>
      </div>
      {siteId === null ? (
        <p className="text-body text-hf-secondary">
          Choose a site to see its maps and import a map from a robot.
        </p>
      ) : site === null ? (
        sitesQuery.isPending ? null : (
          <Notice tone="info" title="Site not found">
            This site doesn't exist, or its maps aren't yours to see.
          </Notice>
        )
      ) : (
        <SiteMaps site={site} canManage={canAtSite(grants, "maps.manage", site.id)} />
      )}
    </ShellPage>
  );
}

function SiteMaps({ site, canManage }: { site: Site; canManage: boolean }) {
  const queryClient = useQueryClient();
  const [importing, setImporting] = useState(false);
  const [confirm, setConfirm] = useState<MapVersionSummary | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  /** The version shown in detail; the current one unless a person chose another. */
  const [chosen, setChosen] = useState<number | null>(null);
  /** The version just made current, for the reminder that robots keep their files. */
  const [madeCurrent, setMadeCurrent] = useState<number | null>(null);
  const maps = useQuery({ queryKey: ["maps", site.id], queryFn: () => mapsApi.listMaps(site.id) });
  const current = maps.data?.maps.find((m) => m.id === maps.data?.currentMapId) ?? null;
  const currentNumber = current?.currentVersion ?? null;
  const shown = chosen ?? currentNumber;
  const labels = mapLabels(maps.data?.maps ?? []);
  const version = useQuery({
    queryKey: ["map-version", site.id, shown],
    queryFn: () => mapsApi.versionDetail(site.id, shown ?? 0),
    enabled: shown !== null,
    // The grid is derived after the import: poll while it is pending (§2 step 7).
    refetchInterval: (q) => (q.state.data?.grid?.state === "pending" ? 2000 : false),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["maps", site.id] });

  const run = async (fn: () => Promise<unknown>) => {
    setFailure(null);
    try {
      await fn();
    } catch (err) {
      refreshOnForbidden(err, queryClient);
      setFailure(err);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {canManage ? (
        <div>
          <Button variant="primary" icon={FileUp} onClick={() => setImporting(true)}>
            Import map
          </Button>
        </div>
      ) : null}
      {failure === null ? null : (
        <Notice
          tone="error"
          title="Map not changed"
          {...(failure instanceof ApiError && failure.requestId !== undefined
            ? { requestId: failure.requestId }
            : {})}
        >
          {mapsRefusalText(failure)}
        </Notice>
      )}
      {maps.error ? (
        <Notice tone="error" title="Maps not loaded">
          {mapsRefusalText(maps.error)}
        </Notice>
      ) : null}
      {maps.data !== undefined && maps.data.maps.length === 0 ? (
        <p className="text-body text-hf-secondary">
          {site.name} has no map yet.
          {canManage ? " Import the robot's point cloud and pose graph to add one." : ""}
        </p>
      ) : null}
      {version.data === undefined ? null : (
        <VersionDetail
          site={site}
          version={version.data}
          isCurrent={version.data.number === currentNumber}
          mapLabel={labels.get(version.data.mapId) ?? "Map"}
          justMadeCurrent={madeCurrent === version.data.number}
          canManage={canManage}
          run={run}
          onShowCurrent={() => setChosen(null)}
        />
      )}
      {(maps.data?.maps ?? []).map((m) => (
        <MapVersions
          key={m.id}
          map={m}
          label={labels.get(m.id) ?? "Map"}
          replacedBy={m.replacedBy === null ? null : (labels.get(m.replacedBy) ?? "another map")}
          isCurrent={m.id === maps.data?.currentMapId}
          shown={version.data?.number ?? null}
          site={site}
          canManage={canManage}
          onShow={(n) => setChosen(n === currentNumber ? null : n)}
          onMakeCurrent={setConfirm}
        />
      ))}
      <ImportDialog
        open={importing}
        onOpenChange={setImporting}
        siteId={site.id}
        siteName={site.name}
        onCommitted={() => void refresh()}
      />
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={`Make version ${confirm?.number ?? ""} current?`}
        consequence={`Version ${confirm?.number ?? ""} is copied as the site's next version and becomes current. Copy its files onto the robots yourself; nothing is sent to them.`}
        confirmLabel={`Make version ${confirm?.number ?? ""} current`}
        onConfirm={async () => {
          if (confirm === null) return;
          let made: number;
          try {
            made = (await mapsApi.makeCurrent(site.id, confirm.number)).number;
          } catch (err) {
            throw new Error(mapsRefusalText(err), { cause: err });
          }
          setConfirm(null);
          setChosen(null);
          setMadeCurrent(made);
          await refresh();
        }}
      />
    </div>
  );
}

function Dl({ items }: { items: [string, React.ReactNode, boolean?][] }) {
  return (
    <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-[max-content_1fr]">
      {items.map(([term, value, mono]) => (
        <div key={term} className="contents">
          <dt className="text-label uppercase text-hf-secondary">{term}</dt>
          <dd
            className={
              mono === true ? "font-data text-data text-hf-primary" : "text-body text-hf-primary"
            }
          >
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Findings({ title, findings }: { title: string; findings: Finding[] }) {
  if (findings.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h3 className="text-h3 text-hf-primary">{title}</h3>
      <ul className="flex flex-col gap-2">
        {findings.map((f) => (
          <li key={`${f.code}-${f.detail}`} className="text-body text-hf-primary">
            <span className="font-data text-data text-hf-secondary">{f.code}</span> {f.detail}
            {f.nodes === undefined || f.nodes.length === 0 ? null : (
              <span className="font-data text-data text-hf-secondary">
                {" "}
                (nodes {f.nodes.slice(0, 20).join(", ")}
                {f.nodes.length > 20 ? ` and ${f.nodes.length - 20} more` : ""})
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * "Map 1", "Map 2", … in the order the site's Maps were created, which is the
 * order of their first version numbers (numbers count per site and only grow).
 */
export function mapLabels(maps: SiteMap[]): Map<string, string> {
  const first = (m: SiteMap) => Math.min(...m.versions.map((v) => v.number));
  return new Map(
    [...maps].sort((a, b) => first(a) - first(b)).map((m, i) => [m.id, `Map ${i + 1}`]),
  );
}

function VersionDetail({
  site,
  version: v,
  isCurrent,
  mapLabel,
  justMadeCurrent,
  canManage,
  run,
  onShowCurrent,
}: {
  site: Site;
  version: MapVersion;
  isCurrent: boolean;
  mapLabel: string;
  justMadeCurrent: boolean;
  canManage: boolean;
  run: (fn: () => Promise<unknown>) => Promise<void>;
  onShowCurrent: () => void;
}) {
  const grid = v.grid;
  return (
    <section
      className="flex flex-col gap-4 rounded-lg bg-hf-surface p-4"
      aria-labelledby="shown-version"
    >
      <h2 id="shown-version" className="text-h2 text-hf-primary">
        {isCurrent ? `Current map · version ${v.number}` : `${mapLabel} · version ${v.number}`}
      </h2>
      {isCurrent ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-body text-hf-secondary">
            This version isn't current. It is shown for reading and export.
          </p>
          <Button variant="ghost" size="sm" onClick={onShowCurrent}>
            Show the current version
          </Button>
        </div>
      )}
      {justMadeCurrent ? (
        <Notice tone="info" title={`Version ${v.number} is current`}>
          The robots still drive on the files they hold. Export the point cloud and the pose graph
          below and copy them onto each robot.
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          icon={Download}
          onClick={() =>
            void run(async () => openDownload((await mapsApi.exportGraph(site.id, v.number)).url))
          }
        >
          Export pose graph
        </Button>
        {canManage ? (
          <Button
            icon={Download}
            onClick={() =>
              void run(async () => openDownload((await mapsApi.exportCloud(site.id, v.number)).url))
            }
          >
            Export point cloud
          </Button>
        ) : null}
      </div>
      <Dl
        items={[
          ["Point cloud", v.base.fileName, true],
          [
            "Size",
            `${fileSizeText(v.base.size)} · ${v.base.points.toLocaleString("en-GB")} points`,
          ],
          ["SHA-256", v.base.sha256, true],
          ["Graph", `${v.nodeCount} nodes · ${v.edgeCount} edges`],
          [
            "Robot map",
            v.graphHeader.mapId ?? "Not in the graph file",
            v.graphHeader.mapId !== null,
          ],
          [
            "Origin",
            v.origin === "import"
              ? "Imported"
              : `Made current from version ${v.madeCurrentFrom ?? "?"}`,
          ],
        ]}
      />
      <section className="flex flex-col gap-2" aria-label="Display grid">
        <h3 className="text-h3 text-hf-primary">Display grid</h3>
        <p className="text-small text-hf-secondary">
          A picture of the map for people: free ground, obstacles, and what the robot's route
          doesn't reach. Nothing plans on it.
        </p>
        {grid === null || grid.state === "pending" ? (
          <p role="status" className="text-body text-hf-secondary">
            The platform is deriving the grid from the point cloud.
          </p>
        ) : grid.state === "failed" ? (
          <Notice tone="info" title="No grid for this map">
            The grid could not be derived from this point cloud. The map can still be used.
          </Notice>
        ) : grid.url === null ? null : (
          <GridCanvas
            url={grid.url}
            label={`Display grid of version ${v.number}: ${grid.width ?? "?"} × ${grid.height ?? "?"} cells of ${grid.resolutionM ?? "?"} m`}
          />
        )}
        {grid === null ? null : <Findings title="Grid warnings" findings={grid.warnings} />}
      </section>
      <Findings title="Warnings" findings={v.warnings} />
      <EdgeLists version={v} />
    </section>
  );
}

function EdgeLists({ version: v }: { version: MapVersion }) {
  if (v.blindEdges.length === 0 && v.speedEdges.length === 0) return null;
  return (
    <div className="flex flex-col gap-4">
      {v.blindEdges.length === 0 ? null : (
        <section className="flex flex-col gap-2" aria-label="Blind edges">
          <h3 className="text-h3 text-hf-primary">Blind edges</h3>
          <p className="font-data text-data text-hf-primary">
            {v.blindEdges.map((e) => `${e.a}–${e.b}`).join(", ")}
          </p>
        </section>
      )}
      {v.speedEdges.length === 0 ? null : (
        <section className="flex flex-col gap-2" aria-label="Speed-limited edges">
          <h3 className="text-h3 text-hf-primary">Speed-limited edges</h3>
          <p className="font-data text-data text-hf-primary">
            {v.speedEdges.map((e) => `${e.a}–${e.b} at ${e.speed} m/s`).join(", ")}
          </p>
        </section>
      )}
    </div>
  );
}

function MapVersions({
  map,
  label,
  replacedBy,
  isCurrent,
  shown,
  site,
  canManage,
  onShow,
  onMakeCurrent,
}: {
  map: SiteMap;
  label: string;
  replacedBy: string | null;
  isCurrent: boolean;
  shown: number | null;
  site: Site;
  canManage: boolean;
  onShow: (number: number) => void;
  onMakeCurrent: (v: MapVersionSummary) => void;
}) {
  const columns: Column<MapVersionSummary>[] = [
    {
      key: "number",
      header: "Version",
      cell: (v) => v.number,
      mono: true,
      align: "end",
      width: "6rem",
    },
    {
      key: "origin",
      header: "Origin",
      cell: (v) => v.note ?? (v.origin === "import" ? "Imported" : "Made current again"),
    },
    {
      key: "created",
      header: "Created",
      cell: (v) => siteTime(v.createdAt, site.timezone),
      mono: true,
    },
    {
      key: "state",
      header: "State",
      cell: (v) => (isCurrent && v.number === map.currentVersion ? "Current" : ""),
    },
  ];
  columns.push({
    key: "actions",
    header: "Actions",
    align: "end",
    width: canManage ? "18rem" : "10rem",
    cell: (v) => (
      <div className="flex justify-end gap-2">
        {v.number === shown ? null : (
          <Button variant="ghost" size="sm" onClick={() => onShow(v.number)}>
            {`Show version ${v.number}`}
          </Button>
        )}
        {!canManage || (isCurrent && v.number === map.currentVersion) ? null : (
          <Button size="sm" onClick={() => onMakeCurrent(v)}>
            Make current
          </Button>
        )}
      </div>
    ),
  });
  const title = isCurrent
    ? `${label} · current`
    : `${label} · replaced${replacedBy === null ? "" : ` by ${replacedBy}`}`;
  return (
    <section className="flex flex-col gap-2" aria-label={title}>
      <h2 className="text-h2 text-hf-primary">
        {title}
        {map.robotMapId === null ? null : (
          <span className="font-data text-data text-hf-secondary"> {map.robotMapId}</span>
        )}
      </h2>
      <DataTable
        columns={columns}
        rows={map.versions}
        getRowId={(v) => String(v.number)}
        empty={{ icon: MapIcon, title: "No versions" }}
      />
    </section>
  );
}
