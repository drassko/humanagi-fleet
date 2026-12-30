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
  History,
  nodeYaw,
  type MapDocument,
  type VersionGraphInput,
} from "@humanagi/shared/maps/editor";
import {
  applyEdit,
  draftFields,
  emptyRouteDraft,
  hasIntentLocks,
  intentOf,
  isChainHead,
  moveEdit,
  requestFields,
  unitBounds,
  type Edit,
  type Intent,
  type Notice as IntentNotice,
  type RouteDraftDocument,
  type RouteFinding,
  type StoredLeg,
  type Target,
} from "@humanagi/shared/routes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker, useNavigate, useParams } from "@tanstack/react-router";
import {
  CheckCheck,
  GitCompare,
  LockOpen,
  Redo2,
  Route as RouteIcon,
  Send,
  Sparkles,
  Undo2,
} from "lucide-react";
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
import { compareRoutes } from "./compare";
import { ComparePanel } from "./ComparePanel";
import { FindingsList } from "./FindingsList";
import { LegCache, RETRIES, RETRY_MS } from "./leg-cache";
import { NodePicker } from "./NodePicker";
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
/** While "Add via-point" is armed, route-graph nodes can be picked (F-17b TP §10). */
const LOCKED_ARMED: ReadonlySet<LayerId> = new Set<LayerId>([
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

/** A published version as a document the planner shows (its stored stops, locks and legs). */
export function documentOf(v: RouteVersionView): RouteDraftDocument {
  return {
    ...emptyRouteDraft(),
    robotModel: v.robotModel,
    startNode: v.startNode,
    endNode: v.endNode,
    stops: (v.stops ?? []).map((s) => ({
      poiId: s.poiId,
      locked: s.locked === true,
      via: [...(s.via ?? [])],
    })),
    endLocked: v.endLocked === true,
    endVia: [...(v.endVia ?? [])],
    viaMapId: v.mapId ?? null,
    legs: { versionNumber: v.mapVersion, items: v.legs ?? [] },
  };
}

/** The leg into stop k (or the end, k = n) and its via-points. */
export function legVias(intent: Intent): number[][] {
  return [...intent.stops.map((s) => s.via), intent.endVia];
}

/** A snapshot the planner's undo keeps: intent and the accepted plan (F-17b TP §9). */
interface Snap {
  intent: Intent;
  plan: RouteDraftDocument["plan"];
}

/** Every row locked to the one before and the end leg too: nothing for a plan to order. */
function everyStopLocked(intent: Intent): boolean {
  return intent.stops.length > 0 && intent.stops.every((s) => s.locked) && intent.endLocked;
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
  const intent = useMemo(() => intentOf(doc), [doc]);
  const editor = routeId !== null;
  /** Without `routes.edit` or `routes.plan` the route is shown, never changed (G5). */
  const viewOnly = !editor && !canPlan;
  const editing = state.status === "editing" || (state.status === "local" && !viewOnly);

  const maps = useQuery({ queryKey: mapsKey(siteId), queryFn: () => mapsApi.listMaps(siteId) });
  const currentMap = maps.data?.maps.find((m) => m.id === maps.data?.currentMapId) ?? null;
  const currentMapId = maps.data?.currentMapId ?? null;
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

  // ─── Undo and redo of intent (F-17b TP §10) ───
  const history = useRef<History<Snap> | null>(null);
  const [historyTick, setHistoryTick] = useState(0);
  const snapOf = (d: RouteDraftDocument): Snap => ({ intent: intentOf(d), plan: d.plan });
  useEffect(() => {
    // A load, reload, take-over, stale-revision reload, publish or discard starts it again.
    history.current = new History<Snap>(snapOf(doc));
    setHistoryTick((t) => t + 1);
  }, [state.loadSeq]);

  // People who may not edit see the route as published; those who may plan start from it.
  const seeded = useRef(false);
  const seededIntent = useRef<string>(JSON.stringify(intentOf(emptyRouteDraft())));
  useEffect(() => {
    if (editor || seeded.current || published.data === undefined) return;
    seeded.current = true;
    const d = documentOf(published.data);
    seededIntent.current = JSON.stringify(intentOf(d));
    history.current = new History<Snap>(snapOf(d));
    act.setDoc(d);
  }, [editor, published.data]);

  // Operators keep nothing: leaving with edits asks first (F-17b TP §10).
  const localDirty =
    state.status === "local" && !viewOnly && JSON.stringify(intent) !== seededIntent.current;
  useBlocker({
    shouldBlockFn: () =>
      localDirty && !window.confirm("Leave the planner? Your changes are not kept."),
    enableBeforeUnload: () => localDirty,
  });

  const { theme } = useTheme();
  const colours: MapColours = useMemo(() => {
    void theme;
    return readMapColours(document.documentElement);
  }, [theme]);

  const nodes = useMemo(
    () => new Map((mapDoc.data?.nodes ?? []).map((n) => [n.id, { x: n.x, y: n.y }])),
    [mapDoc.data],
  );
  const nodeName = useMemo(
    () => new Map((mapDoc.data?.nodes ?? []).map((n) => [n.id, n.name])),
    [mapDoc.data],
  );
  const headingOf = useMemo(
    () =>
      new Map(
        (mapDoc.data?.nodes ?? []).map((n) => {
          const deg = Math.round((nodeYaw(n) * 180) / Math.PI);
          return [n.id, ((deg % 360) + 360) % 360];
        }),
      ),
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
  const nodeLabel = (id: number): string => {
    const name = nodeName.get(id);
    return name ? `${name} (node ${id})` : `node ${id}`;
  };

  const [selected, setSelected] = useState<number | null>(null);
  const [changedLegs, setChangedLegs] = useState<ReadonlySet<number>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<"plan" | "validate" | "publish" | null>(null);
  const [findings, setFindings] = useState<RouteFinding[] | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dropped, setDropped] = useState<string[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const [arming, setArming] = useState<Target | null>(null);
  const [compareWith, setCompareWith] = useState<number | null>(null);
  const cache = useRef(new LegCache());

  const stopNodes = (d: RouteDraftDocument): number[] =>
    d.stops.map((s) => poiById.get(s.poiId)?.nodeId ?? -1);
  const ends = (d: RouteDraftDocument): number[] | null =>
    d.startNode === null || d.endNode === null ? null : [d.startNode, ...stopNodes(d), d.endNode];

  /** A leg on the current version, through its via-points; retries while tables are built and on 429. */
  const lookUp = useCallback(
    async (from: number, via: number[], to: number): Promise<StoredLeg | null> => {
      if (number === null) return null;
      const hit = cache.current.get(number, from, via, to);
      if (hit !== undefined) return hit;
      let limited = 0;
      for (;;) {
        try {
          const l = await routesApi.leg(siteId, number, from, to, via);
          if (l.nodes.length === 0) {
            cache.current.putUnreachable(number, from, via, to);
            return null;
          }
          const { nodes: ns, anchors, hops, lengthM, timeS } = l;
          const leg = { from, to, nodes: ns, anchors, hops, lengthM, timeS };
          cache.current.put(number, via, leg);
          return leg;
        } catch (err) {
          if (err instanceof ApiError && err.type === "route-tables-pending") {
            setRefreshing(true);
            await sleep(pendingRetry.ms);
            continue;
          }
          if (err instanceof ApiError && err.status === 429 && limited < RETRIES) {
            limited += 1;
            setMessage("Refreshing legs…");
            await sleep(RETRY_MS.value);
            continue;
          }
          if (err instanceof ApiError && err.status === 429) {
            setMessage("Legs could not be refreshed. Try again.");
            return null;
          }
          throw err;
        }
      }
    },
    [siteId, number],
  );

  /**
   * The legs of a document from the cache, looking up only the missing ones (F-17b
   * TP §10). With `all`, every leg is looked up again and changes are marked (CUJ 5).
   * An answer for an older edit only fills the cache.
   */
  const relegs = useCallback(
    async (next: RouteDraftDocument, previous: RouteDraftDocument | null, all = false) => {
      const gen = cache.current.next();
      const e = ends(next);
      if (e === null || number === null || e.includes(-1)) {
        act.setDoc({ ...next, legs: { versionNumber: number, items: [] } });
        return;
      }
      if (all) cache.current = new LegCache();
      // The document's own legs, when on this version, are known already.
      if (!all && previous !== null && previous.legs.versionNumber === number) {
        const pv = legVias(intentOf(previous));
        previous.legs.items.forEach((l, k) => cache.current.put(number, pv[k] ?? [], l));
      }
      const vias = legVias(intentOf(next));
      const old = previous?.legs.items ?? [];
      const items: StoredLeg[] = [];
      const changed = new Set<number>();
      let missing = false;
      for (let k = 0; k + 1 < e.length; k += 1) {
        const from = e[k] as number;
        const to = e[k + 1] as number;
        const via = vias[k] ?? [];
        const l = await lookUp(from, via, to);
        if (!cache.current.current(gen) && !all) return;
        if (l === null) {
          setMessage(
            via.length > 0
              ? `There is no path from node ${from} to node ${to} through via-point${via.length > 1 ? "s" : ""} ${via.join(", ")}.`
              : `There is no path from node ${from} to node ${to}.`,
          );
          missing = true;
          continue;
        }
        const kept = old[k];
        if (all && kept !== undefined && legChanged(kept, l)) changed.add(k);
        items.push(l);
      }
      setRefreshing(false);
      if (all) setChangedLegs(changed);
      // Autosave keeps legs only when every one is known (TP §10).
      act.setDoc({
        ...next,
        legs: missing ? { versionNumber: null, items: [] } : { versionNumber: number, items },
      });
    },
    [number, lookUp, poiById],
  );

  // A map publish while the planner is open: every leg is looked up again (CUJ 5).
  const seenNumber = useRef<number | null>(null);
  useEffect(() => {
    if (number === null || mapDoc.data === undefined) return;
    const before = seenNumber.current;
    seenNumber.current = number;
    // Locks and via-points chosen on a replaced Map are cleared (TP §2).
    if (editing && currentMapId !== null) {
      const r = applyEdit(intentOf(doc), { kind: "syncMap" }, { currentMapId });
      if (r.notices.length > 0) {
        commit(
          { ...doc, ...draftFields(r.intent), plan: r.planCleared ? null : doc.plan },
          r.notices,
        );
        return;
      }
    }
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
  }, [number, mapDoc.data, state.status, currentMapId]);

  const noticeText = (n: IntentNotice): string => {
    if (n.kind === "all_unlocked") return "All legs unlocked.";
    if (n.kind === "map_replaced")
      return "The map was replaced: locks and via-points were removed.";
    const stop = n.stop === "end" ? "the end dock" : (poiById.get(n.stop)?.name ?? "a stop");
    const via =
      n.removedVia.length === 0
        ? ""
        : n.removedVia.length === 1
          ? `; its via-point at ${nodeLabel(n.removedVia[0] as number)} was removed`
          : `; its ${n.removedVia.length} via-points were removed`;
    return `Leg into ${stop} unlocked${via}.`;
  };

  /** Records an undo step, shows the notices and looks the legs up. */
  function commit(next: RouteDraftDocument, ns: IntentNotice[]) {
    history.current?.apply(snapOf(next));
    setHistoryTick((t) => t + 1);
    setNotices(ns.map(noticeText));
    void relegs(next, doc);
  }

  /** Every intent edit goes through `applyEdit` (TP §9). */
  const edit = (e: Edit) => {
    if (!editing) return;
    const timed = e.kind === "setLock" || e.kind.endsWith("Via");
    if (timed) performance.mark("route-edit-start");
    const r = applyEdit(intent, e, { currentMapId });
    const next = { ...doc, ...draftFields(r.intent), plan: r.planCleared ? null : doc.plan };
    commit(next, r.notices);
    if (timed) requestAnimationFrame(() => performance.mark("route-edit-end"));
  };

  const restore = (snap: Snap | undefined) => {
    if (snap === undefined) return;
    const next = { ...doc, ...draftFields(snap.intent), plan: snap.plan };
    setHistoryTick((t) => t + 1);
    setNotices([]);
    void relegs(next, doc);
  };
  const undo = () => {
    if (editing && history.current?.canUndo) restore(history.current.undo());
  };
  const redo = () => {
    if (editing && history.current?.canRedo) restore(history.current.redo());
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t !== null && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z") return;
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });

  // Escape disarms "Add via-point" (TP §10).
  useEffect(() => {
    if (arming === null) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setArming(null);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [arming]);

  const togglePoi = (poiId: string) => {
    const at = doc.stops.findIndex((s) => s.poiId === poiId);
    edit(at >= 0 ? { kind: "removeStop", index: at } : { kind: "addStop", poiId });
  };

  const move = (i: number, by: -1 | 1) => {
    const e = moveEdit(intent, i, by);
    if (e === null) return;
    performance.mark("route-reorder-start");
    const r = applyEdit(intent, e, { currentMapId });
    const next = { ...doc, ...draftFields(r.intent), plan: r.planCleared ? null : doc.plan };
    history.current?.apply(snapOf(next));
    setHistoryTick((t) => t + 1);
    setNotices(r.notices.map(noticeText));
    void relegs(next, doc).then(() => {
      requestAnimationFrame(() => performance.mark("route-reorder-end"));
    });
    const [head, tail] = unitBounds(intent, i);
    setSelected(e.kind === "moveChain" ? e.to + (i - head) : (e as { to: number }).to);
    void tail;
  };

  /** A drag ended on row `to`: a chain's head drags its block, any other row moves alone. */
  const drop = (from: number, to: number) => {
    if (isChainHead(intent, from)) {
      const [head, tail] = unitBounds(intent, from);
      const size = tail - head + 1;
      const target = to > tail ? to - size + 1 : to;
      edit({ kind: "moveChain", head, to: Math.max(0, target) });
    } else {
      edit({ kind: "moveStop", from, to });
    }
  };

  const autoPlan = async () => {
    if (number === null || doc.robotModel === null || doc.stops.length === 0) return;
    setBusy("plan");
    setMessage(null);
    try {
      const { planId } = await routesApi.requestPlan(siteId, {
        mapVersion: number,
        robotModel: doc.robotModel,
        ...requestFields(intent),
        order: { kind: "free" },
      });
      let row: PlanRow = await routesApi.plan(siteId, planId);
      const started = Date.now();
      while (row.state === "pending" && Date.now() - started < 30_000) {
        await sleep(1000);
        row = await routesApi.plan(siteId, planId);
      }
      const result = row.result;
      if (row.reason === "engine_outdated") {
        setMessage("The planner service is out of date. Plan again when the upgrade has finished.");
        return;
      }
      if (result === null || row.state === "failed" || row.state === "pending") {
        setMessage("The plan didn't finish. Try again.");
        return;
      }
      if (result.version.number !== number) {
        setMessage("The map changed; plan again.");
        return;
      }
      setDropped(result.dropped.map((d) => d.message));
      // The plan's legs go into the cache, so accepting it looks nothing up.
      result.legs.forEach((l) => {
        const a = result.stops[l.from];
        const b = result.stops[l.to];
        if (a === undefined || b === undefined) return;
        cache.current.put(number, b.via ?? [], {
          from: a.nodeId,
          to: b.nodeId,
          nodes: l.nodes,
          anchors: l.anchors,
          hops: l.hops,
          lengthM: l.lengthM,
          timeS: l.timeS,
        });
      });
      const r = applyEdit(
        intent,
        { kind: "acceptPlan", result: { stops: result.stops, dropped: result.dropped } },
        { currentMapId },
      );
      const next = {
        ...doc,
        ...draftFields(r.intent),
        plan: { planId, result: result as unknown as Record<string, unknown> },
      };
      commit(next, r.notices);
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

  const legEnds = (target: Target): [number | null, number | null] => {
    const e = ends(doc);
    if (e === null) return [null, null];
    const k = target === "end" ? doc.stops.length : target;
    return [e[k] ?? null, e[k + 1] ?? null];
  };

  const onClick = (e: CanvasEvent) => {
    if (!editing) return;
    if (arming !== null && e.pick.layer === "node" && e.pick.nodeId !== undefined) {
      const [from, to] = legEnds(arming);
      if (e.pick.nodeId === from || e.pick.nodeId === to) return;
      edit({ kind: "addVia", target: arming, nodeId: e.pick.nodeId });
      setArming(null);
      return;
    }
    if (e.pick.layer === "poi" && e.pick.poiId !== undefined) togglePoi(e.pick.poiId);
  };

  // ─── Compare (F-17b TP §10) ───
  const compareVersion = useQuery({
    queryKey: ["routes", siteId, viewedRouteId ?? "new", "version", compareWith ?? 0],
    queryFn: () => routesApi.version(siteId, viewedRouteId ?? "", compareWith ?? 0),
    enabled: viewedRouteId !== null && compareWith !== null,
  });
  const cv = compareVersion.data;
  const sameMap = cv !== undefined && cv.validity?.state !== "map_replaced";
  const compareMap = useQuery({
    queryKey: ["routes", siteId, "map-doc", cv?.mapVersion ?? 0],
    queryFn: () => versionDocument(siteId, cv?.mapVersion ?? 0),
    enabled: cv !== undefined && sameMap,
  });
  const comparison = useMemo(() => {
    if (cv === undefined) return null;
    return compareRoutes(
      { stops: intent.stops, endVia: intent.endVia, legs: doc.legs.items },
      { stops: cv.stops ?? [], endVia: cv.endVia ?? [], legs: cv.legs ?? [] },
      cv.validity ?? null,
    );
  }, [cv, intent, doc.legs.items]);
  const compareNodes = useMemo(
    () => new Map((compareMap.data?.nodes ?? []).map((n) => [n.id, { x: n.x, y: n.y }])),
    [compareMap.data],
  );

  const lockedLegs = [
    ...intent.stops.flatMap((s, k) => (s.locked ? [k] : [])),
    ...(intent.endLocked ? [intent.stops.length] : []),
  ];
  const allVias = legVias(intent).flat();
  const layers = useMemo(
    () =>
      routeLayers(doc.legs.items, stopNodes(doc), nodes, selected, colours, {
        vias: allVias,
        lockedLegs,
        compare:
          cv !== undefined && sameMap && compareMap.data !== undefined
            ? { legs: cv.legs ?? [], nodes: compareNodes }
            : null,
      }),
    [doc, nodes, selected, colours, poiById, cv, sameMap, compareMap.data, compareNodes],
  );
  const notPlanned = useMemo(() => {
    const result = doc.plan?.result as
      { dropped?: { poiId: string | null; reason: string; message: string }[] } | undefined;
    return new Map(
      (result?.dropped ?? [])
        .filter((d) => d.reason === "chain_dropped" && d.poiId !== null)
        .map((d) => [d.poiId as string, `Not planned: ${d.message}`]),
    );
  }, [doc.plan]);
  const stopRows: StopRow[] = doc.stops.map((s, i) => {
    const node = poiById.get(s.poiId)?.nodeId ?? null;
    return {
      poiId: s.poiId,
      name: poiById.get(s.poiId)?.name ?? "A POI not on this map version",
      nodeId: node,
      changed: changedLegs.has(i),
      locked: intent.stops[i]?.locked ?? false,
      via: (intent.stops[i]?.via ?? []).map((v) => ({ nodeId: v, label: nodeLabel(v) })),
      heading: node === null ? null : (headingOf.get(node) ?? null),
      notPlanned: notPlanned.get(s.poiId) ?? null,
      chainHead: isChainHead(intent, i),
    };
  });
  const endRow =
    doc.endNode === null
      ? null
      : {
          name: doc.endNode === 0 ? "Node 0 · home" : `Node ${doc.endNode}`,
          locked: intent.endLocked,
          via: intent.endVia.map((v) => ({ nodeId: v, label: nodeLabel(v) })),
        };
  const changedList = [...changedLegs].sort((a, b) => a - b);
  const lengthM = doc.legs.items.reduce((sum, l) => sum + l.lengthM, 0);
  const timeS = doc.legs.items.reduce((sum, l) => sum + l.timeS, 0);
  const title = route.data?.name ?? (viewedRouteId === null ? "Try a plan" : "Route");
  const anyLock = hasIntentLocks(intent);
  const lockedCount = lockedLegs.length;
  const viaCount = allVias.length;
  void historyTick;
  const armedName =
    arming === null
      ? ""
      : arming === "end"
        ? "the end dock"
        : (poiById.get(doc.stops[arming]?.poiId ?? "")?.name ?? "a stop");
  const armedExclude = new Set(legEnds(arming ?? 0).filter((n): n is number => n !== null));
  const versions = route.data?.versions ?? [];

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
      <div role="status" aria-live="polite" className="flex flex-col gap-1">
        {notices.map((n) => (
          <p key={n} className="text-small text-hf-primary">
            {n}
          </p>
        ))}
      </div>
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
      <p className="text-small text-hf-secondary">
        {`${lockedCount} ${lockedCount === 1 ? "leg" : "legs"} locked · ${viaCount} ${viaCount === 1 ? "via-point" : "via-points"}`}
      </p>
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
              locked={arming === null ? LOCKED : LOCKED_ARMED}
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
                if (editing && code !== null) edit({ kind: "setRobotModel", code });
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
              onValueChange={(v) => edit({ kind: "setStart", node: Number(v) })}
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
              onValueChange={(v) => edit({ kind: "setEnd", node: Number(v) })}
              placeholder="Choose a dock"
            />
          </Field>
          <PoiPicker
            pois={pois}
            chosen={new Set(doc.stops.map((s) => s.poiId))}
            disabled={!editing}
            onToggle={togglePoi}
          />
          {arming !== null && editing ? (
            <NodePicker
              nodes={(mapDoc.data?.nodes ?? []).map((n) => ({ id: n.id, name: n.name }))}
              exclude={armedExclude}
              legName={armedName}
              onPick={(nodeId) => {
                edit({ kind: "addVia", target: arming, nodeId });
                setArming(null);
              }}
              onClose={() => setArming(null)}
            />
          ) : null}
          <StopList
            stops={stopRows}
            end={endRow}
            disabled={!editing}
            mapVersion={number}
            selected={selected}
            onSelect={setSelected}
            onMove={move}
            onRemove={(i) => edit({ kind: "removeStop", index: i })}
            onEdit={edit}
            onAddVia={setArming}
            onDrop={drop}
          />
          {editing ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                icon={Undo2}
                aria-label="Undo"
                onClick={undo}
                {...(history.current?.canUndo === true
                  ? {}
                  : { disabledReason: "Nothing to undo" })}
              />
              <Button
                variant="ghost"
                icon={Redo2}
                aria-label="Redo"
                onClick={redo}
                {...(history.current?.canRedo === true
                  ? {}
                  : { disabledReason: "Nothing to redo" })}
              />
            </div>
          ) : null}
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
                    : everyStopLocked(intent)
                      ? { disabledReason: "Every stop is locked" }
                      : {})}
              >
                {anyLock ? "Re-plan unlocked" : "Auto-plan"}
              </Button>
            ) : null}
            {canPlan && anyLock && editing ? (
              <Button icon={LockOpen} onClick={() => edit({ kind: "unlockAll" })}>
                Unlock all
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
          {versions.length > 0 ? (
            <div className="flex flex-wrap items-end gap-2">
              <Button icon={GitCompare} onClick={() => setCompareWith(latest)}>
                {`Compare with r${latest}`}
              </Button>
              {versions.length > 1 ? (
                <Field label="Compare with version">
                  <Select
                    options={versions.map((v) => ({
                      value: String(v.number),
                      label: `r${v.number}`,
                    }))}
                    value={compareWith === null ? null : String(compareWith)}
                    onValueChange={(v) => setCompareWith(Number(v))}
                    placeholder="Choose a version"
                  />
                </Field>
              ) : null}
            </div>
          ) : null}
          {comparison !== null && compareWith !== null ? (
            <ComparePanel
              comparison={comparison}
              versionNumber={compareWith}
              mapVersion={number}
              name={(id) =>
                id === "start"
                  ? "the start"
                  : id === "end"
                    ? "the end"
                    : (poiById.get(id)?.name ?? "a POI not on this map version")
              }
              onClose={() => setCompareWith(null)}
            />
          ) : null}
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
