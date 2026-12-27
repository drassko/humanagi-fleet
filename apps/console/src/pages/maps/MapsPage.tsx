import {
  Button,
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
import { Download, FileUp, Map as MapIcon, PencilRuler, Send } from "lucide-react";
import { useState } from "react";
import { mapsKey, mapVersionKey } from "../../shell/LiveProvider";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { ApiError, peopleApi, refreshOnForbidden, type Site } from "../people-api";
import { robotsApi } from "../robots/robots-api";
import { editorApi, editorRefusalText } from "./editor/editor-api";
import { GridCanvas } from "./GridCanvas";
import { ImportDialog } from "./ImportDialog";
import {
  mapLabels,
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
 * maps.manage holders also import, export the point cloud, open the editor,
 * roll back to an earlier version through the editor, and give the current
 * published version to a robot (F-15a §9, §11). What a person may not do is
 * hidden, not disabled.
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
  const navigate = useNavigate();
  const [importing, setImporting] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  /** The version shown in detail; the current one unless a person chose another. */
  const [chosen, setChosen] = useState<number | null>(null);
  const maps = useQuery({ queryKey: mapsKey(site.id), queryFn: () => mapsApi.listMaps(site.id) });
  const current = maps.data?.maps.find((m) => m.id === maps.data?.currentMapId) ?? null;
  const currentNumber = current?.currentVersion ?? null;
  const shown = chosen ?? currentNumber;
  const labels = mapLabels(maps.data?.maps ?? []);
  const version = useQuery({
    queryKey: mapVersionKey(site.id, shown ?? 0),
    queryFn: () => mapsApi.versionDetail(site.id, shown ?? 0),
    enabled: shown !== null,
    // The grid is derived after the import: poll while it is pending (§2 step 7).
    refetchInterval: (q) => (q.state.data?.grid?.state === "pending" ? 2000 : false),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: mapsKey(site.id) });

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
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" icon={FileUp} onClick={() => setImporting(true)}>
            Import map
          </Button>
          {current === null ? null : (
            <Button
              icon={PencilRuler}
              onClick={() => void navigate({ to: `/maps/${site.id}/edit` })}
            >
              Edit map
            </Button>
          )}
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
          onRollback={(v) =>
            void navigate({ to: `/maps/${site.id}/edit`, search: { rollback: v.number } })
          }
        />
      ))}
      {canManage ? <VersionGiven site={site} /> : null}
      <ImportDialog
        open={importing}
        onOpenChange={setImporting}
        siteId={site.id}
        siteName={site.name}
        onCommitted={() => void refresh()}
        versions={(current?.versions ?? []).map((v) => v.number).sort((x, y) => x - y)}
        {...(canManage
          ? {
              onReview: (id: string) =>
                void navigate({ to: `/maps/${site.id}/edit`, search: { review: id } }),
            }
          : {})}
        current={
          current === null || currentNumber === null || version.data?.number !== currentNumber
            ? null
            : {
                mapId: current.id,
                versionNumber: currentNumber,
                baseSha256: version.data.base.sha256,
              }
        }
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

function VersionDetail({
  site,
  version: v,
  isCurrent,
  mapLabel,
  canManage,
  run,
  onShowCurrent,
}: {
  site: Site;
  version: MapVersion;
  isCurrent: boolean;
  mapLabel: string;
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
      {canManage && isCurrent ? <GiveToRobot site={site} version={v} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          icon={Download}
          onClick={() =>
            void run(async () => openDownload((await mapsApi.exportGraph(site.id, v.number)).url))
          }
        >
          Export pose graph (for viewing)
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
          ["POIs", `${v.poiCount ?? 0}`],
          [
            "Robot map",
            v.graphHeader.mapId ?? "Not in the graph file",
            v.graphHeader.mapId !== null,
          ],
          [
            "Origin",
            v.origin === "import"
              ? "Imported"
              : v.origin === "published"
                ? "Published in the editor"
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
      <Findings
        title="Publish findings"
        findings={(v.findings ?? []).map((f) => ({ code: f.rule, detail: f.detail }))}
      />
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
  onRollback,
}: {
  map: SiteMap;
  label: string;
  replacedBy: string | null;
  isCurrent: boolean;
  shown: number | null;
  site: Site;
  canManage: boolean;
  onShow: (number: number) => void;
  onRollback: (v: MapVersionSummary) => void;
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
      cell: (v) =>
        v.note ??
        (v.origin === "import"
          ? "Imported"
          : v.origin === "published"
            ? "Published"
            : "Made current again"),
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
        {!canManage || !isCurrent || v.number === map.currentVersion ? null : (
          <Button size="sm" onClick={() => onRollback(v)}>
            {`Roll back to version ${v.number}`}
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

/**
 * F-15a (design §9): gives the current published version to a robot at the
 * site: the file carries the robot's own node-id window and the platform's
 * stamp. Copy it onto the robot; nothing is sent to it.
 */
function GiveToRobot({ site, version }: { site: Site; version: MapVersion }) {
  const queryClient = useQueryClient();
  const robots = useQuery({
    queryKey: ["robots", site.id],
    queryFn: () => robotsApi.list(site.id),
  });
  const [robotId, setRobotId] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [given, setGiven] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (version.origin === "import" || version.origin === "made_current") {
    return (
      <p className="text-body text-hf-secondary">
        This version was imported. Publish it once in the editor before giving it to a robot.
      </p>
    );
  }
  const give = async () => {
    if (robotId === null) return;
    setBusy(true);
    setFailure(null);
    try {
      const file = await editorApi.handover(site.id, version.number, robotId);
      const url = URL.createObjectURL(file.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.fileName;
      document.body.append(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setGiven(file.fileName);
      await queryClient.invalidateQueries({ queryKey: ["handovers", site.id] });
    } catch (err) {
      setFailure(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Give to a robot" className="flex flex-col gap-2">
      <h3 className="text-h3 text-hf-primary">Give to a robot</h3>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-64">
          <Field label="Robot">
            <Select
              options={(robots.data?.items ?? []).map((r) => ({ value: r.id, label: r.name }))}
              value={robotId}
              onValueChange={setRobotId}
              placeholder="Choose a robot"
            />
          </Field>
        </div>
        <Button
          icon={Send}
          loading={busy}
          onClick={() => void give()}
          {...(robotId === null ? { disabledReason: "Choose a robot first" } : {})}
        >
          {`Download version ${version.number} for the robot`}
        </Button>
      </div>
      {given === null ? null : (
        <Notice tone="info" title="File ready">
          {`${given} is downloaded. Copy it onto the robot; nothing is sent to it.`}
        </Notice>
      )}
      {failure === null ? null : (
        <Notice
          tone="error"
          title="Not given to the robot"
          {...(failure instanceof ApiError && failure.requestId !== undefined
            ? { requestId: failure.requestId }
            : {})}
        >
          {editorRefusalText(failure)}
        </Notice>
      )}
    </section>
  );
}

/** F-15a (design §9): each robot's latest version given at the site. */
function VersionGiven({ site }: { site: Site }) {
  const siteId = site.id;
  const handovers = useQuery({
    queryKey: ["handovers", siteId],
    queryFn: () => editorApi.latestHandovers(siteId),
  });
  const robots = useQuery({ queryKey: ["robots", siteId], queryFn: () => robotsApi.list(siteId) });
  const names = new Map((robots.data?.items ?? []).map((r) => [r.id, r.name]));
  const rows = handovers.data?.items ?? [];
  if (rows.length === 0) return null;
  return (
    <section aria-label="Version given" className="flex flex-col gap-2">
      <h2 className="text-h2 text-hf-primary">Version given to each robot</h2>
      <DataTable
        columns={[
          { key: "robot", header: "Robot", cell: (h) => names.get(h.robotId) ?? h.robotId },
          {
            key: "version",
            header: "Version",
            cell: (h) => h.versionNumber,
            mono: true,
            align: "end",
            width: "6rem",
          },
          {
            key: "how",
            header: "How",
            cell: (h) => (h.kind === "export" ? "Given" : "Robot's changes accepted"),
          },
          {
            key: "at",
            header: "When",
            cell: (h) => siteTime(h.createdAt, site.timezone),
            mono: true,
          },
        ]}
        rows={rows}
        getRowId={(h) => h.id}
        empty={{ icon: MapIcon, title: "No versions given" }}
      />
    </section>
  );
}
