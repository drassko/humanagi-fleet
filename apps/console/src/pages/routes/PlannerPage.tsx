import {
  Button,
  Field,
  KpiTile,
  Notice,
  readMapColours,
  Select,
  type MapColours,
} from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import {
  fromVersion,
  type MapDocument,
  type VersionGraphInput,
} from "@humanagi/shared/maps/editor";
import {
  emptyRouteDraft,
  type RouteDraftDocument,
  type RouteFinding,
  type StoredLeg,
} from "@humanagi/shared/routes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { CheckCheck, Route as RouteIcon, Send, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchGrid, type GridCodes } from "../../map/grid-image";
import type { MapGridImage } from "../../map/MapView";
import { mapsKey, useWatchSites } from "../../shell/LiveProvider";
import { useMe } from "../../shell/registry";
import { ShellPage } from "../../shell/states/states";
import { useTheme } from "../../shell/ThemeProvider";
import { EditorCanvas, type CanvasEvent, type LayerId } from "../maps/editor/EditorCanvas";
import { editorApi } from "../maps/editor/editor-api";
import { mapsApi } from "../maps/maps-api";
import { ApiError, call } from "../people-api";
import { robotsApi } from "../robots/robots-api";
import { FindingsList } from "./FindingsList";
import { PoiPicker, type PickablePoi } from "./PoiPicker";
import { routeLayers } from "./route-layers";
import { lengthText, routesApi, timeText, type PlanRow, type RouteVersionView } from "./routes-api";
import { routesKey, ValidityTag } from "./RoutesPage";
import { StopList, type StopRow } from "./StopList";
import { useRouteDraft } from "./use-route-draft";
import { ValidityNotices } from "./ValidityNotices";

/** While the new version's tables are being built, leg lookups are retried every 10 s (TP §4). */
export const PENDING_RETRY_MS = 10_000;
/** The retry wait in use; tests shorten it. */
export const pendingRetry = { ms: PENDING_RETRY_MS };
/** Every layer but the POIs is locked: a locked layer cannot be picked (TP §7). */
const LOCKED: ReadonlySet<LayerId> = new Set<LayerId>([
  "graph",
  "walls",
  "no_go",
  "speed",
  "docks",
  "notes",
]);
const NOTHING: ReadonlySet<LayerId> = new Set<LayerId>();
const NO_MEASURE = { from: null, to: null };

/** The planner (F-17a TP §7): `/routes/$siteId/new` (try a plan) and `/routes/$siteId/$routeId`. */
export function PlannerPage() {
  const me = useMe();
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const siteId = params["siteId"] ?? "";
  const routeId = params["routeId"] ?? null;
  const grants = me.tenant?.grants ?? [];
  const canEdit = routeId !== null && canAtSite(grants, "routes.edit", siteId);
  return (
    <Planner
      key={`${siteId}:${routeId ?? "new"}`}
      siteId={siteId}
      routeId={canEdit ? routeId : null}
      viewedRouteId={routeId}
      personId={me.person.id}
      canPlan={canAtSite(grants, "routes.plan", siteId)}
      canOpenEditor={canAtSite(grants, "maps.manage", siteId)}
      tenantAdmin={grants.some((g) => g.role === "tenant_admin")}
    />
  );
}

/** A published version as a document the planner shows (its stored stops and legs). */
export function documentOf(v: RouteVersionView): RouteDraftDocument {
  return {
    ...emptyRouteDraft(),
    robotModel: v.robotModel,
    startNode: v.startNode,
    endNode: v.endNode,
    stops: (v.stops ?? []).map((s) => ({ poiId: s.poiId })),
    legs: { versionNumber: v.mapVersion, items: v.legs ?? [] },
  };
}

/** Whether a leg looked up again differs from the one kept: its nodes or its anchors (TP §4). */
export function legChanged(kept: StoredLeg, now: StoredLeg): boolean {
  return kept.nodes.join() !== now.nodes.join() || kept.anchors.join() !== now.anchors.join();
}

async function versionDocument(siteId: string, number: number): Promise<MapDocument> {
  const [graph, zones, notes, pois] = await Promise.all([
    call<VersionGraphInput>(`/v1/sites/${siteId}/map-versions/${number}/graph`),
    editorApi.zones(siteId, number),
    editorApi.notes(siteId, number),
    editorApi.pois(siteId, number),
  ]);
  return fromVersion(
    { ...graph, extraKeys: graph.extraKeys ?? [] },
    { zones: zones.items, notes: notes.items, pois: pois.items },
  );
}

/** Whether someone else's lease is still running; only a tenant admin takes a live one (F-15a §3). */
function leaseLive(draft: { holder: unknown; leaseExpiresAt: string | null } | null): boolean {
  return (
    draft !== null &&
    draft.holder !== null &&
    draft.leaseExpiresAt !== null &&
    Date.parse(draft.leaseExpiresAt) > Date.now()
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Planner({
  siteId,
  routeId,
  viewedRouteId,
  personId,
  canPlan,
  canOpenEditor,
  tenantAdmin,
}: {
  siteId: string;
  /** The route the person edits; null when they may only plan (or try a plan), or only look. */
  routeId: string | null;
  viewedRouteId: string | null;
  personId: string;
  canPlan: boolean;
  canOpenEditor: boolean;
  tenantAdmin: boolean;
}) {
  const navigate = useNavigate();
  const client = useQueryClient();
  useWatchSites([siteId]);
  const [state, act] = useRouteDraft(siteId, routeId, personId);
  const doc = state.doc;
  const editor = routeId !== null;
  /** Without `routes.edit` or `routes.plan` the route is shown, never changed (G5). */
  const viewOnly = !editor && !canPlan;
  const editing = state.status === "editing" || (state.status === "local" && !viewOnly);

  const maps = useQuery({ queryKey: mapsKey(siteId), queryFn: () => mapsApi.listMaps(siteId) });
  const currentMap = maps.data?.maps.find((m) => m.id === maps.data?.currentMapId) ?? null;
  const number = currentMap?.currentVersion ?? null;
  const mapDoc = useQuery({
    queryKey: ["routes", siteId, "map-doc", number ?? 0],
    queryFn: () => versionDocument(siteId, number ?? 0),
    enabled: number !== null,
  });
  const version = useQuery({
    queryKey: ["map-version", siteId, number ?? 0],
    queryFn: () => mapsApi.versionDetail(siteId, number ?? 0),
    enabled: number !== null,
  });
  const g = version.data?.grid ?? null;
  const codes = useQuery<GridCodes>({
    queryKey: ["map-grid", siteId, number ?? 0],
    queryFn: () => fetchGrid(g?.url ?? ""),
    enabled: g?.state === "ready" && g.url !== null,
    staleTime: Infinity,
  });
  const grid: MapGridImage | null = useMemo(
    () =>
      codes.data === undefined || g?.resolutionM == null || g.originX == null || g.originY == null
        ? null
        : { codes: codes.data, resolutionM: g.resolutionM, originX: g.originX, originY: g.originY },
    [codes.data, g?.resolutionM, g?.originX, g?.originY],
  );
  const models = useQuery({ queryKey: ["robot-models"], queryFn: () => robotsApi.models() });
  const route = useQuery({
    queryKey: ["routes", siteId, viewedRouteId ?? "new", "route"],
    queryFn: () => routesApi.route(siteId, viewedRouteId ?? ""),
    enabled: viewedRouteId !== null,
  });
  const latest = route.data?.versions[0]?.number ?? 0;
  /** The latest version, with its validity on the current map version (TP §7 banners). */
  const published = useQuery({
    queryKey: ["routes", siteId, viewedRouteId ?? "new", "version", latest],
    queryFn: () => routesApi.version(siteId, viewedRouteId ?? "", latest),
    enabled: viewedRouteId !== null && latest > 0,
  });
  // People who may not edit see the route as published; those who may plan start from it.
  const seeded = useRef(false);
  useEffect(() => {
    if (editor || seeded.current || published.data === undefined) return;
    seeded.current = true;
    act.setDoc(documentOf(published.data));
  }, [editor, published.data]);

  const { theme } = useTheme();
  const colours: MapColours = useMemo(() => {
    void theme;
    return readMapColours(document.documentElement);
  }, [theme]);

  const nodes = useMemo(
    () => new Map((mapDoc.data?.nodes ?? []).map((n) => [n.id, { x: n.x, y: n.y }])),
    [mapDoc.data],
  );
  const docks = useMemo(
    () => (mapDoc.data?.nodes ?? []).filter((n) => n.id === 0 || n.dock).map((n) => n.id),
    [mapDoc.data],
  );
  const pois: PickablePoi[] = useMemo(
    () => (mapDoc.data?.pois ?? []).map((p) => ({ id: p.id, name: p.name, nodeId: p.nodeId })),
    [mapDoc.data],
  );
  const poiById = useMemo(() => new Map(pois.map((p) => [p.id, p])), [pois]);

  const [selected, setSelected] = useState<number | null>(null);
  const [changedLegs, setChangedLegs] = useState<ReadonlySet<number>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<"plan" | "validate" | "publish" | null>(null);
  const [findings, setFindings] = useState<RouteFinding[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dropped, setDropped] = useState<string[]>([]);

  const stopNodes = (d: RouteDraftDocument): number[] =>
    d.stops.map((s) => poiById.get(s.poiId)?.nodeId ?? -1);
  const ends = (d: RouteDraftDocument): number[] | null =>
    d.startNode === null || d.endNode === null ? null : [d.startNode, ...stopNodes(d), d.endNode];

  /** A leg on the current version, retrying while its tables are built. */
  const lookUp = useCallback(
    async (from: number, to: number): Promise<StoredLeg | null> => {
      if (number === null) return null;
      for (;;) {
        try {
          const l = await routesApi.leg(siteId, number, from, to);
          if (l.nodes.length === 0) return null;
          const { nodes: ns, anchors, hops, lengthM, timeS } = l;
          return { from, to, nodes: ns, anchors, hops, lengthM, timeS };
        } catch (err) {
          if (err instanceof ApiError && err.type === "route-tables-pending") {
            setRefreshing(true);
            await sleep(pendingRetry.ms);
            continue;
          }
          throw err;
        }
      }
    },
    [siteId, number],
  );

  /** Looks up the legs whose ends changed (all of them with `all`), keeping the rest. */
  const relegs = useCallback(
    async (next: RouteDraftDocument, previous: RouteDraftDocument | null, all = false) => {
      const e = ends(next);
      if (e === null || number === null || e.includes(-1)) {
        act.setDoc({ ...next, legs: { versionNumber: number, items: [] } });
        return;
      }
      const old = previous?.legs.items ?? [];
      const items: StoredLeg[] = [];
      const changed = new Set<number>();
      for (let k = 0; k + 1 < e.length; k += 1) {
        const from = e[k] as number;
        const to = e[k + 1] as number;
        const kept = old[k];
        if (!all && kept !== undefined && kept.from === from && kept.to === to) {
          items.push(kept);
          continue;
        }
        const l = await lookUp(from, to);
        if (l === null) {
          setMessage(`There is no path from node ${from} to node ${to}.`);
          continue;
        }
        if (all && kept !== undefined && legChanged(kept, l)) changed.add(k);
        items.push(l);
      }
      setRefreshing(false);
      if (all) setChangedLegs(changed);
      act.setDoc({ ...next, legs: { versionNumber: number, items } });
    },
    [number, lookUp, poiById],
  );

  // A map publish while the planner is open: every leg is looked up again (CUJ 5).
  const seenNumber = useRef<number | null>(null);
  useEffect(() => {
    if (number === null || mapDoc.data === undefined) return;
    const before = seenNumber.current;
    seenNumber.current = number;
    if (
      editing &&
      doc.legs.items.length > 0 &&
      ((before !== null && before !== number) ||
        (doc.legs.versionNumber !== null && doc.legs.versionNumber !== number))
    ) {
      setMessage(`Map version ${number} was published. Refreshing legs.`);
      void relegs(doc, doc, true).then(() => setMessage(null));
    } else if (
      editing &&
      doc.legs.items.length === 0 &&
      doc.stops.length > 0 &&
      ends(doc) !== null
    ) {
      void relegs(doc, null, true);
    }
  }, [number, mapDoc.data, state.status]);

  const update = (next: RouteDraftDocument) => {
    if (editing) void relegs(next, doc);
  };

  const togglePoi = (poiId: string) => {
    const has = doc.stops.some((s) => s.poiId === poiId);
    update({
      ...doc,
      plan: null,
      stops: has ? doc.stops.filter((s) => s.poiId !== poiId) : [...doc.stops, { poiId }],
    });
  };

  const move = (i: number, by: -1 | 1) => {
    const j = i + by;
    if (j < 0 || j >= doc.stops.length) return;
    const stops = [...doc.stops];
    [stops[i], stops[j]] = [stops[j] as { poiId: string }, stops[i] as { poiId: string }];
    performance.mark("route-reorder-start");
    void relegs({ ...doc, stops }, doc).then(() => {
      requestAnimationFrame(() => performance.mark("route-reorder-end"));
    });
    setSelected(j);
  };

  const autoPlan = async () => {
    if (number === null || doc.robotModel === null || doc.stops.length === 0) return;
    setBusy("plan");
    setMessage(null);
    try {
      const { planId } = await routesApi.requestPlan(siteId, {
        mapVersion: number,
        robotModel: doc.robotModel,
        stops: doc.stops,
        ...(doc.startNode === null ? {} : { start: { nodeId: doc.startNode } }),
        ...(doc.endNode === null ? {} : { end: { nodeId: doc.endNode } }),
        order: { kind: "free" },
      });
      let row: PlanRow = await routesApi.plan(siteId, planId);
      const started = Date.now();
      while (row.state === "pending" && Date.now() - started < 30_000) {
        await sleep(1000);
        row = await routesApi.plan(siteId, planId);
      }
      const result = row.result;
      if (result === null || row.state === "failed" || row.state === "pending") {
        setMessage("The plan didn't finish. Try again.");
        return;
      }
      if (result.version.number !== number) {
        setMessage("The map changed; plan again.");
        return;
      }
      setDropped(result.dropped.map((d) => d.message));
      const stops = result.stops.filter((s) => s.kind === "poi" && s.poiId !== null);
      const nodeOf = (k: number) => result.stops[k]?.nodeId ?? -1;
      const first = result.stops[0];
      const last = result.stops.at(-1);
      act.setDoc({
        ...doc,
        startNode: first?.nodeId ?? doc.startNode,
        endNode: last?.nodeId ?? doc.endNode,
        stops: stops.map((s) => ({ poiId: s.poiId as string })),
        plan: { planId, result: result as unknown as Record<string, unknown> },
        legs: {
          versionNumber: number,
          items: result.legs.map((l) => ({
            from: nodeOf(l.from),
            to: nodeOf(l.to),
            nodes: l.nodes,
            anchors: l.anchors,
            hops: l.hops,
            lengthM: l.lengthM,
            timeS: l.timeS,
          })),
        },
      });
    } catch {
      setMessage("The plan could not be requested. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const validate = async () => {
    if (routeId === null) return;
    setBusy("validate");
    try {
      await act.flush();
      setFindings((await routesApi.findings(siteId, routeId)).findings);
    } catch {
      setMessage("Validation could not run. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    const fencing = act.fencing();
    if (routeId === null || fencing === null) return;
    setBusy("publish");
    try {
      await act.flush();
      const done = await routesApi.publish(siteId, routeId, fencing, null);
      await client.invalidateQueries({ queryKey: routesKey(siteId) });
      void navigate({ to: `/routes/${siteId}/${routeId}/versions/${done.number}` });
    } catch (err) {
      const type = err instanceof ApiError ? err.type : "";
      setMessage(
        type === "legs-mismatch"
          ? "The map changed since these legs were computed. Refresh and check them."
          : type === "findings-block"
            ? "Fix the blocking findings before publishing."
            : type === "route-tables-pending"
              ? "Travel tables are being built. Try again in a moment."
              : "The route could not be published.",
      );
      if (type === "legs-mismatch") void relegs(doc, doc, true);
    } finally {
      setBusy(null);
    }
  };

  const onClick = (e: CanvasEvent) => {
    if (e.pick.layer === "poi" && e.pick.poiId !== undefined && editing) togglePoi(e.pick.poiId);
  };

  const layers = useMemo(
    () => routeLayers(doc.legs.items, stopNodes(doc), nodes, selected, colours),
    [doc, nodes, selected, colours, poiById],
  );
  const stopRows: StopRow[] = doc.stops.map((s, i) => ({
    poiId: s.poiId,
    name: poiById.get(s.poiId)?.name ?? "A POI not on this map version",
    nodeId: poiById.get(s.poiId)?.nodeId ?? null,
    changed: changedLegs.has(i),
  }));
  const changedList = [...changedLegs].sort((a, b) => a - b);
  const lengthM = doc.legs.items.reduce((sum, l) => sum + l.lengthM, 0);
  const timeS = doc.legs.items.reduce((sum, l) => sum + l.timeS, 0);
  const title = route.data?.name ?? (viewedRouteId === null ? "Try a plan" : "Route");

  return (
    <ShellPage title={title}>
      <p className="text-small text-hf-secondary">
        <Link className="text-hf-accent underline" to={`/routes/${siteId}`}>
          Routes
        </Link>
        {number === null ? null : ` · map version ${number}`}
        {latest > 0 && viewedRouteId !== null ? (
          <>
            {" · "}
            <Link
              className="text-hf-accent underline"
              to={`/routes/${siteId}/${viewedRouteId}/versions/${latest}`}
            >
              Published r{latest}
            </Link>
          </>
        ) : null}
        {canOpenEditor ? (
          <>
            {" · "}
            <Link className="text-hf-accent underline" to={`/maps/${siteId}/edit`}>
              Open in map editor
            </Link>
          </>
        ) : null}
      </p>
      {viewedRouteId !== null && published.data !== undefined ? (
        <section aria-label="Validity" className="flex flex-col gap-2">
          <p className="text-small text-hf-secondary">
            r{latest} on map version {number ?? "—"}:{" "}
            <ValidityTag validity={published.data.validity ?? null} />
          </p>
          <ValidityNotices validity={published.data.validity ?? null} />
        </section>
      ) : null}
      {!editor && canPlan ? (
        <Notice tone="info" title="Plans are not kept. Ask a site manager to save a route." />
      ) : null}
      {state.status === "readonly" &&
      state.draft?.holder !== null &&
      state.draft?.holder !== undefined ? (
        <Notice tone="info" title={`Being edited by ${state.draft.holder.name ?? "someone"}.`} />
      ) : null}
      {state.status === "readonly" && (tenantAdmin || !leaseLive(state.draft)) ? (
        <div>
          <Button onClick={() => void act.takeOver()}>Take over</Button>
        </div>
      ) : null}
      {refreshing ? (
        <Notice tone="info" title={`Map version ${number ?? ""} was published. Refreshing legs.`} />
      ) : null}
      {message !== null ? <Notice tone="info" title={message} /> : null}
      {changedList.length > 0 ? (
        <Notice tone="info" title="Check these legs before publishing">
          <ul>
            {changedList.map((k) => (
              <li key={k}>{`Leg ${k + 1} changed on version ${number ?? ""}`}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      {dropped.length > 0 ? (
        <Notice tone="info" title="The plan dropped some stops">
          <ul>
            {dropped.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </Notice>
      ) : null}
      <div className="flex flex-wrap gap-4">
        <KpiTile label="Distance" value={lengthM > 0 ? lengthText(lengthM) : null} />
        <KpiTile label="Travel time" value={timeS > 0 ? timeText(timeS) : null} />
        <KpiTile label="Stops" value={String(doc.stops.length)} />
        <KpiTile label="Energy" value="Not estimated" />
        <KpiTile label="Capture time" value="Not estimated" />
      </div>
      <div className="flex min-h-[32rem] flex-wrap gap-4">
        <div className="flex min-w-80 flex-1">
          {mapDoc.data !== undefined ? (
            <EditorCanvas
              label={`Route planner map: ${doc.stops.length} stops`}
              grid={grid}
              doc={mapDoc.data}
              tool="select"
              selection={
                selected === null || doc.stops[selected] === undefined
                  ? null
                  : { kind: "poi", id: doc.stops[selected].poiId }
              }
              hidden={NOTHING}
              locked={LOCKED}
              held={null}
              measure={NO_MEASURE}
              readOnly
              onClick={onClick}
              onDrag={() => undefined}
              onDrawn={() => undefined}
              extraLayers={layers}
            />
          ) : (
            <p role="status" className="text-body text-hf-secondary">
              {number === null ? "This site has no map yet." : "Loading the map…"}
            </p>
          )}
        </div>
        <aside className="flex w-96 flex-col gap-4 rounded-lg bg-hf-surface p-4">
          <Field label="Robot model">
            <Select
              options={(models.data ?? []).map((m) => ({
                value: m.code,
                label: `${m.code} · ${m.name}`,
              }))}
              value={doc.robotModel}
              onValueChange={(code) => {
                if (editing) act.setDoc({ ...doc, robotModel: code });
              }}
              placeholder="Choose a robot model"
            />
          </Field>
          <Field label="Start dock">
            <Select
              options={docks.map((d) => ({
                value: String(d),
                label: d === 0 ? "Node 0 · home" : `Node ${d}`,
              }))}
              value={doc.startNode === null ? null : String(doc.startNode)}
              onValueChange={(v) => update({ ...doc, startNode: Number(v) })}
              placeholder="Choose a dock"
            />
          </Field>
          <Field label="End dock">
            <Select
              options={docks.map((d) => ({
                value: String(d),
                label: d === 0 ? "Node 0 · home" : `Node ${d}`,
              }))}
              value={doc.endNode === null ? null : String(doc.endNode)}
              onValueChange={(v) => update({ ...doc, endNode: Number(v) })}
              placeholder="Choose a dock"
            />
          </Field>
          <PoiPicker
            pois={pois}
            chosen={new Set(doc.stops.map((s) => s.poiId))}
            disabled={!editing}
            onToggle={togglePoi}
          />
          <StopList
            stops={stopRows}
            disabled={!editing}
            mapVersion={number}
            selected={selected}
            onSelect={setSelected}
            onMove={move}
            onRemove={(i) =>
              update({ ...doc, plan: null, stops: doc.stops.filter((_, k) => k !== i) })
            }
          />
          <div className="flex flex-wrap gap-2">
            {canPlan ? (
              <Button
                icon={Sparkles}
                loading={busy === "plan"}
                onClick={() => void autoPlan()}
                {...(doc.robotModel === null || doc.stops.length === 0
                  ? { disabledReason: "Choose a robot model and at least one POI" }
                  : !editing
                    ? { disabledReason: "Take over the draft first" }
                    : {})}
              >
                Auto-plan
              </Button>
            ) : null}
            {editor ? (
              <>
                <Button
                  icon={CheckCheck}
                  loading={busy === "validate"}
                  onClick={() => void validate()}
                >
                  Validate
                </Button>
                <Button
                  variant="primary"
                  icon={Send}
                  loading={busy === "publish"}
                  onClick={() => void publish()}
                  {...(state.status !== "editing"
                    ? { disabledReason: "Take over the draft first" }
                    : {})}
                >
                  {`Publish r${latest + 1}`}
                </Button>
              </>
            ) : null}
          </div>
          <FindingsList findings={findings} />
          {findings === null && editor ? (
            <p className="text-small text-hf-muted">
              Validate to check the route. Closures and battery reserve are not checked; capture
              time is not estimated.
            </p>
          ) : null}
        </aside>
      </div>
      {viewedRouteId === null && !editor ? null : (
        <p className="text-small text-hf-muted">
          <RouteIcon className="inline" size={14} aria-hidden="true" /> The route follows the
          published route graph; the robot finds its own way between anchors.
        </p>
      )}
    </ShellPage>
  );
}
