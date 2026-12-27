/**
 * What a page showing a site's live map reads (F-14a Technical Plan §1): the
 * site's maps and periods, the current version with its grid and route graph
 * (F-13's reads), the positions read for the robots asked, and live positions,
 * held in a PoseStore. Used by the live map page (all robots) and the robot
 * page's panel (one robot).
 *
 * F-15a (and F-15b's POIs): the drawn version's zones, docks and notes, and the version each
 * robot was given last (`GET /handovers/latest`).
 *
 * Without the "positions" feature (an api older than F-14a) the map is drawn
 * without robots and nothing about positions is asked (CUJ 6).
 */
import { mapOfPosition } from "@humanagi/shared/maps/map-rule";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  mapLabels,
  mapsApi,
  type MapList,
  type MapVersion,
  type RouteGraph,
} from "../pages/maps/maps-api";
import {
  mapsKey,
  mapVersionKey,
  positionsKey,
  useLiveFeatures,
  useLivePositions,
  useLiveStatus,
  useWatchSites,
} from "../shell/LiveProvider";
import { editorApi } from "../pages/maps/editor/editor-api";
import { fetchGrid, type GridCodes } from "./grid-image";
import type { MapGridImage, MapOverlay, OverlayPoi } from "./MapView";
import { periodsOf, PoseStore, type TrackLatest, type TrackSnapshot } from "./pose-store";

/** "Live", "Connecting…", "Reconnecting…" or the older-api sentence (Technical Plan §8). */
export type LiveMapStatus = "live" | "connecting" | "reconnecting" | "unavailable";

export interface LiveMap {
  maps: MapList | undefined;
  mapsPending: boolean;
  /** The site's current Map, or null when the site has none. */
  mapId: string | null;
  version: MapVersion | undefined;
  /** "Map 2 · v7". */
  mapLabel: string | null;
  labels: Map<string, string>;
  grid: MapGridImage | null;
  gridState: "pending" | "ready" | "failed" | "none";
  graph: RouteGraph | null;
  tracks: TrackSnapshot;
  /** Whether this server sends live positions (the "positions" feature). */
  positionsAvailable: boolean;
  status: LiveMapStatus;
  /** The time the current Map first became current, for the re-map notice; null for a site's first Map. */
  remappedAt: number | null;
  /** "Map 2 · v7 (reported)" or "(assumed — the robot does not report its map)", for a position on the Map. */
  placeText: (latest: TrackLatest) => string;
  /** F-14b: the previous version is still drawn while the asked version's detail, graph or grid loads. */
  versionLoading: boolean;
  /** F-15a: the drawn version's zones, docks and notes; null until read. */
  overlay: MapOverlay | null;
  /** F-15a: the version number each robot was given last, by robot id. */
  versionGiven: ReadonlyMap<string, number>;
}

const NO_TRACKS: TrackSnapshot = new Map();

/** F-15b: each POI at its node's position; a POI whose node isn't in the graph read is left out. */
export function placePois(
  pois: readonly { poiId: string; nodeId: number; name: string }[],
  nodes: readonly { id: number; x: number; y: number }[],
): OverlayPoi[] {
  const at = new Map(nodes.map((n) => [n.id, n]));
  return pois.flatMap((p) => {
    const n = at.get(p.nodeId);
    return n === undefined ? [] : [{ id: p.poiId, name: p.name, nodeId: p.nodeId, x: n.x, y: n.y }];
  });
}

export interface LiveMapOptions {
  /** False in History mode (F-14b): no positions read and no live subscription. */
  positions?: boolean;
  /** F-14b: draw this site version (the Map current at the slider's moment) instead of the current one. */
  versionNumber?: number | null;
}

export function useLiveMap(
  siteId: string | undefined,
  robots: "all" | readonly string[],
  robotIds: readonly string[],
  options: LiveMapOptions = {},
): LiveMap {
  const features = useLiveFeatures();
  const liveStatus = useLiveStatus();
  const positionsWanted = options.positions ?? true;
  const positionsAvailable = positionsWanted && (features?.includes("positions") ?? false);
  useWatchSites(siteId === undefined ? [] : [siteId]);

  const maps = useQuery({
    queryKey: mapsKey(siteId ?? ""),
    queryFn: () => mapsApi.listMaps(siteId ?? ""),
    enabled: siteId !== undefined,
  });
  const currentMapId = maps.data?.currentMapId ?? null;
  const current = maps.data?.maps.find((m) => m.id === currentMapId) ?? null;
  // F-14b: an earlier version's Map, from the site's periods (version numbers count per site).
  const askedVersion = options.versionNumber ?? null;
  const askedPeriod =
    askedVersion === null ? undefined : maps.data?.periods?.find((p) => p.number === askedVersion);
  const mapId = askedPeriod?.mapId ?? currentMapId;
  const number = askedPeriod !== undefined ? askedVersion : (current?.currentVersion ?? null);
  const labels = useMemo(() => mapLabels(maps.data?.maps ?? []), [maps.data]);
  const periods = useMemo(() => periodsOf(maps.data?.periods), [maps.data]);

  const version = useQuery({
    queryKey: mapVersionKey(siteId ?? "", number ?? 0),
    queryFn: () => mapsApi.versionDetail(siteId ?? "", number ?? 0),
    enabled: siteId !== undefined && number !== null,
    // F-14b: keep drawing the previous version while the slider's next one loads.
    placeholderData: (previous) => previous,
    // The grid is derived after an import: poll while it is pending.
    refetchInterval: (q) => (q.state.data?.grid?.state === "pending" ? 5_000 : false),
  });
  const graph = useQuery({
    queryKey: ["map-graph", siteId ?? "", number ?? 0],
    queryFn: () => mapsApi.graph(siteId ?? "", number ?? 0),
    enabled: siteId !== undefined && number !== null,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
  });
  // F-15a: the version's zones and notes, read once per version.
  const zones = useQuery({
    queryKey: ["map-zones", siteId ?? "", number ?? 0],
    queryFn: () => editorApi.zones(siteId ?? "", number ?? 0),
    enabled: siteId !== undefined && number !== null,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
    retry: false,
  });
  const notes = useQuery({
    queryKey: ["map-notes", siteId ?? "", number ?? 0],
    queryFn: () => editorApi.notes(siteId ?? "", number ?? 0),
    enabled: siteId !== undefined && number !== null,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
    retry: false,
  });
  // F-15b: the version's POIs, read once per version.
  const pois = useQuery({
    queryKey: ["map-pois", siteId ?? "", number ?? 0],
    queryFn: () => editorApi.pois(siteId ?? "", number ?? 0),
    enabled: siteId !== undefined && number !== null,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
    retry: false,
  });
  const handovers = useQuery({
    queryKey: ["handovers", siteId ?? "", "latest"],
    queryFn: () => editorApi.latestHandovers(siteId ?? ""),
    enabled: siteId !== undefined,
    retry: false,
  });
  const overlay: MapOverlay | null = useMemo(
    () =>
      zones.data === undefined && notes.data === undefined && graph.data === undefined
        ? null
        : {
            zones: zones.data?.items ?? [],
            notes: notes.data?.items ?? [],
            docks: (graph.data?.nodes ?? []).filter((n) => n.dock === true || n.id === 0),
            pois: placePois(pois.data?.items ?? [], graph.data?.nodes ?? []),
          },
    [zones.data, notes.data, graph.data, pois.data],
  );
  const versionGiven = useMemo(
    () => new Map((handovers.data?.items ?? []).map((h) => [h.robotId, h.versionNumber])),
    [handovers.data],
  );
  const g = version.data?.grid ?? null;
  // Fetched once per version: the signed link may expire while the page stays open.
  const codes = useQuery<GridCodes>({
    queryKey: ["map-grid", siteId ?? "", number ?? 0],
    queryFn: () => fetchGrid(g?.url ?? ""),
    enabled: g?.state === "ready" && g.url !== null,
    staleTime: Infinity,
    placeholderData: (previous) => previous,
    retry: 1,
  });
  // Built only when its values change: a new grid object repaints the whole
  // grid and uploads it to the GPU again (slow on software WebGL).
  const resolutionM = g?.resolutionM ?? null;
  const originX = g?.originX ?? null;
  const originY = g?.originY ?? null;
  const grid: MapGridImage | null = useMemo(
    () =>
      codes.data !== undefined && resolutionM !== null && originX !== null && originY !== null
        ? { codes: codes.data, resolutionM, originX, originY }
        : null,
    [codes.data, resolutionM, originX, originY],
  );

  // One store per Map; the periods follow the maps read.
  const store = useMemo(() => (mapId === null ? null : new PoseStore(mapId, [])), [mapId]);
  useEffect(() => store?.setPeriods(periods), [store, periods]);
  const tracks = useSyncExternalStore(
    store?.subscribe ?? noSubscribe,
    store?.getSnapshot ?? noTracks,
  );

  const ids = [...robotIds].sort();
  const positions = useQuery({
    queryKey: [...positionsKey(siteId ?? "", mapId ?? ""), ids.join(",")],
    queryFn: () => mapsApi.positions(siteId ?? "", mapId ?? "", ids),
    enabled: positionsAvailable && siteId !== undefined && mapId !== null && ids.length > 0,
  });
  useEffect(() => {
    if (positions.data !== undefined) store?.load(positions.data);
  }, [store, positions.data]);
  useLivePositions(positionsAvailable && mapId !== null ? siteId : undefined, robots, (p) =>
    store?.add(p),
  );

  const remappedAt = useMemo(() => {
    if (mapId === null) return null;
    const own = periods.filter((p) => p.mapId === mapId);
    const first = Math.min(...own.map((p) => p.currentFrom));
    const earlier = periods.some((p) => p.mapId !== mapId && p.currentFrom <= first);
    return own.length > 0 && earlier ? first : null;
  }, [periods, mapId]);

  const mapLabel =
    mapId === null || number === null ? null : `${labels.get(mapId) ?? "Map"} · v${number}`;

  const placeText = (latest: TrackLatest): string => {
    const placed = mapOfPosition(periods, { mapVersion: latest.mapVersion, at: latest.at });
    if ("reason" in placed) return "";
    const where = `${labels.get(placed.mapId) ?? "Map"} · v${placed.version}`;
    return placed.basis === "reported"
      ? `${where} (reported)`
      : `${where} (assumed — the robot does not report its map)`;
  };

  return {
    maps: maps.data,
    mapsPending: maps.isPending && siteId !== undefined,
    mapId,
    version: version.data,
    mapLabel,
    labels,
    grid,
    gridState:
      g === null
        ? "none"
        : codes.isError
          ? "failed"
          : g.state === "ready" && grid === null
            ? "pending"
            : g.state,
    graph: graph.data ?? null,
    tracks: store === null ? NO_TRACKS : tracks,
    positionsAvailable,
    status:
      liveStatus === "paused"
        ? "reconnecting"
        : features === null
          ? "connecting"
          : positionsAvailable
            ? "live"
            : "unavailable",
    remappedAt,
    placeText,
    versionLoading: version.isPlaceholderData || graph.isPlaceholderData || codes.isPlaceholderData,
    overlay,
    versionGiven,
  };
}

const noSubscribe = () => () => undefined;
const noTracks = () => NO_TRACKS;
