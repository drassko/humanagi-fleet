/**
 * The map editor (F-15a design §3–§5, §8, §11, §13; plan items 33–35):
 * `/maps/$siteId/edit`, for maps.manage at the site only. A layer list with
 * visibility and lock, the tools, the canvas, a properties panel, the findings
 * (checked locally as the person edits, with the ratchet against the base),
 * and a table twin for every layer, so every map action has a list equivalent.
 * The draft is held, saved and renewed by `useDraft`; publishing runs the
 * worker's job and reloads the draft on the new version.
 */
import {
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Field,
  MapZoneSwatch,
  Notice,
  Select,
  Tabs,
  TextInput,
  type Column,
} from "@humanagi/design-system";
import { canAtSite } from "@humanagi/shared/access";
import {
  compileEdgeSettings,
  deleteNode,
  deleteNote,
  deleteZone,
  disconnect,
  addNote,
  addZone,
  EditRefused,
  ratchet,
  readGroundIndex,
  renameNode,
  setDock,
  setEdge,
  updateNote,
  updateZone,
  validate,
  deletePoi,
  makePoi,
  movePoi,
  poiCandidates,
  renamePoi,
  removedSlots,
  resetTaskParam,
  setAim,
  setTaskParam,
  slotLabel,
  islands,
  type DocEdge,
  type DocNode,
  type DocNote,
  type DocZone,
  type Finding,
  type MapDocument,
} from "@humanagi/shared/maps/editor";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { GitCompare, Map as MapIcon, Redo2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchGrid, type GridCodes } from "../../../map/grid-image";
import type { MapGridImage } from "../../../map/MapView";
import { useMe } from "../../../shell/registry";
import { ShellPage } from "../../../shell/states/states";
import { ApiError, peopleApi } from "../../people-api";
import { robotsApi } from "../../robots/robots-api";
import { mapsApi, reasonText } from "../maps-api";
import { ComparePanel } from "./ComparePanel";
import { EditorCanvas, type CanvasEvent, type LayerId, type Tool } from "./EditorCanvas";
import { editorApi, editorRefusalText } from "./editor-api";
import { LevelPicker } from "./LevelPicker";
import { PublishDialog, type OldZone } from "./PublishDialog";
import { ReviewPanel } from "./ReviewPanel";
import { AddPoisDialog } from "./AddPoisDialog";
import { PoiPanel } from "./PoiPanel";
import { PoiTable } from "./PoiTable";
import { addAt, heightResolver } from "./tools/add-node";
import { connectStep } from "./tools/connect";
import { zoneFrom } from "./tools/draw-polygon";
import { wallFrom } from "./tools/draw-wall";
import { distanceOf, measureStep, type Measure } from "./tools/measure";
import { moveTo } from "./tools/move";
import { select, type Selection } from "./tools/select";
import { useDraft } from "./use-draft";

const TOOLS: { id: Tool; label: string }[] = [
  { id: "select", label: "Select" },
  { id: "move", label: "Move" },
  { id: "add-node", label: "Add node" },
  { id: "connect", label: "Connect" },
  { id: "draw-wall", label: "Draw wall" },
  { id: "draw-no-go", label: "Draw no-go zone" },
  { id: "draw-speed", label: "Draw speed zone" },
  { id: "add-note", label: "Add note" },
  { id: "make-poi", label: "Make POI" },
  { id: "measure", label: "Measure" },
];

const LAYERS: { id: LayerId; label: string }[] = [
  { id: "graph", label: "Route graph" },
  { id: "walls", label: "Walls" },
  { id: "no_go", label: "No-go zones" },
  { id: "speed", label: "Speed zones" },
  { id: "docks", label: "Docks" },
  { id: "notes", label: "Notes" },
  { id: "pois", label: "POIs" },
];

const ZONE_HELP: Record<DocZone["kind"], (limit: number | null) => string> = {
  wall: () =>
    "The route graph avoids this zone. The robot can still leave the graph when it relocates, avoids an obstacle, plans between nodes or makes its first hop.",
  no_go: () =>
    "The route graph avoids this zone. The robot can still leave the graph when it relocates, avoids an obstacle, plans between nodes or makes its first hop.",
  speed: (limit) =>
    `Edges in this zone are written to the graph file at no more than ${limit ?? "?"} m/s. Off the graph, and on the robot's first hop, the robot isn't limited. Edges within 0.7 m (the robot's arrival tolerance) count as in the zone. The robot's footprint isn't included yet.`,
};

const KIND_WORD: Record<DocZone["kind"], string> = {
  wall: "Wall",
  no_go: "No-go zone",
  speed: "Speed zone",
};

const uuid = () => crypto.randomUUID();
const num = (s: string): number | null => {
  const v = Number(s.replace(",", "."));
  return s.trim() === "" || !Number.isFinite(v) ? null : v;
};

export function EditorPage() {
  const me = useMe();
  const params: Record<string, string | undefined> = useParams({ strict: false });
  const siteId = params["siteId"] ?? "";
  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const site = sites.data?.items.find((s) => s.id === siteId) ?? null;
  const maps = useQuery({ queryKey: ["maps", siteId], queryFn: () => mapsApi.listMaps(siteId) });
  const mapId = maps.data?.currentMapId ?? null;
  const allowed = canAtSite(me.tenant?.grants ?? [], "maps.manage", siteId);
  return (
    <ShellPage title={site === null ? "Edit map" : `Edit map · ${site.name}`}>
      {!allowed ? null : maps.isPending || sites.isPending ? (
        <p role="status" className="text-body text-hf-secondary">
          Loading the map…
        </p>
      ) : mapId === null ? (
        <Notice tone="info" title="No map yet">
          This site has no map to edit. Import the robot's point cloud and pose graph on the Maps
          page first.
        </Notice>
      ) : (
        <Editor
          siteId={siteId}
          mapId={mapId}
          personId={me.person.id}
          tenantAdmin={(me.tenant?.grants ?? []).some((g) => g.role === "tenant_admin")}
        />
      )}
    </ShellPage>
  );
}

function Editor({
  siteId,
  mapId,
  personId,
  tenantAdmin,
}: {
  siteId: string;
  mapId: string;
  personId: string;
  tenantAdmin: boolean;
}) {
  const navigate = useNavigate();
  const search: Record<string, unknown> = useSearch({ strict: false });
  const [state, act] = useDraft(siteId, mapId, personId);
  const { draft, doc, base, status } = state;
  const editing = status === "editing";

  const maps = useQuery({ queryKey: ["maps", siteId], queryFn: () => mapsApi.listMaps(siteId) });
  const thisMap = maps.data?.maps.find((m) => m.id === mapId) ?? null;
  const currentNumber = thisMap?.currentVersion ?? null;
  const version = useQuery({
    queryKey: ["map-version", siteId, currentNumber ?? 0],
    queryFn: () => mapsApi.versionDetail(siteId, currentNumber ?? 0),
    enabled: currentNumber !== null,
  });
  const g = version.data?.grid ?? null;
  const codes = useQuery<GridCodes>({
    queryKey: ["map-grid", siteId, currentNumber ?? 0],
    queryFn: () => fetchGrid(g?.url ?? ""),
    enabled: g?.state === "ready" && g.url !== null,
    staleTime: Infinity,
  });
  const groundUrl = (g as { groundUrl?: string | null } | null)?.groundUrl ?? null;
  const ground = useQuery({
    queryKey: ["map-ground", siteId, currentNumber ?? 0],
    queryFn: async () => readGroundIndex(await editorApi.groundIndex(groundUrl ?? "")),
    enabled: groundUrl !== null,
    staleTime: Infinity,
  });
  const grid: MapGridImage | null = useMemo(
    () =>
      codes.data === undefined || g?.resolutionM == null || g.originX == null || g.originY == null
        ? null
        : { codes: codes.data, resolutionM: g.resolutionM, originX: g.originX, originY: g.originY },
    [codes.data, g?.resolutionM, g?.originX, g?.originY],
  );
  const height = useMemo(() => heightResolver(ground.data ?? null), [ground.data]);

  const [tool, setTool] = useState<Tool>("select");
  const [selection, setSelection] = useState<Selection>(null);
  const [hidden, setHidden] = useState<Set<LayerId>>(new Set());
  const [locked, setLocked] = useState<Set<LayerId>>(new Set());
  const [held, setHeld] = useState<number | null>(null);
  const [measure, setMeasure] = useState<Measure>({ from: null, to: null });
  const [message, setMessage] = useState<string | null>(null);
  // F-15d (TP §7): set when an aim edit removes capture settings; cleared by the next edit,
  // an undo or redo, or another selection.
  const [removedNotice, setRemovedNotice] = useState<string | null>(null);
  const [pickLevel, setPickLevel] = useState<{
    candidates: number[];
    apply: (z: number) => void;
  } | null>(null);
  const [confirm, setConfirm] = useState<{
    title: string;
    consequence: string;
    label: string;
    run: () => void;
  } | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [rollbackTo, setRollbackTo] = useState<number | null>(null);
  const [tab, setTab] = useState("nodes");
  const [comparing, setComparing] = useState(false);
  const [outlined, setOutlined] = useState<ReadonlySet<string>>(new Set());
  // ?review=<id> from the Maps page's import dialog: the robot review panel (design §10).
  const reviewId = typeof search["review"] === "string" ? search["review"] : null;
  const robots = useQuery({
    queryKey: ["robots", siteId],
    queryFn: () => robotsApi.list(siteId),
    enabled: reviewId !== null,
  });

  // ?rollback=N from the Maps page: confirm, then load version N into the draft (design §11).
  useEffect(() => {
    const n = Number(search["rollback"]);
    if (editing && Number.isInteger(n) && n > 0) setRollbackTo(n);
  }, [editing, search]);

  // F-15b (TP §4): the kits the tenant holds, plus any the draft's or the base's POIs name.
  const namedTypes = useMemo(
    () =>
      [
        ...new Set(
          [...(doc?.pois ?? []), ...(base?.pois ?? [])].flatMap((p) =>
            p.sensorPlatformType === null
              ? []
              : [`${p.sensorPlatformType.id}@${p.sensorPlatformType.major}`],
          ),
        ),
      ].sort(),
    [doc?.pois, base?.pois],
  );
  const types = useQuery({
    queryKey: ["sensor-platform-types", siteId, namedTypes.join(",")],
    queryFn: () => editorApi.sensorPlatformTypes(siteId, namedTypes),
    staleTime: 60_000,
  });
  const typeList = useMemo(() => types.data?.items ?? [], [types.data]);
  const [addingPois, setAddingPois] = useState(false);
  const findings = useMemo(
    () =>
      doc === null || base === null
        ? null
        : ratchet(validate(doc, { base, types: typeList }), validate(base)),
    [doc, base, typeList],
  );
  const compiled = useMemo(
    () => (doc === null || base === null ? null : compileEdgeSettings(doc, base)),
    [doc, base],
  );

  const apply = useCallback(
    (next: MapDocument) => {
      setMessage(null);
      setRemovedNotice(null);
      act.apply(next);
    },
    [act],
  );
  const undo = useCallback(() => {
    setRemovedNotice(null);
    act.undo();
  }, [act]);
  const redo = useCallback(() => {
    setRemovedNotice(null);
    act.redo();
  }, [act]);
  useEffect(() => setRemovedNotice(null), [selection]);
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      setMessage(err instanceof EditRefused || err instanceof Error ? err.message : String(err));
    }
  };

  // Ctrl/Cmd+Z undoes, with Shift redoes; Escape clears the tool's state.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target !== null && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.key === "Escape") {
        setSelection(null);
        setHeld(null);
        setMeasure({ from: null, to: null });
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  if (status === "loading" || doc === null || draft === null) {
    return status === "error" ? (
      <Notice tone="error" title="The draft didn't open">
        {editorRefusalText(state.problem)}
      </Notice>
    ) : (
      <p role="status" className="text-body text-hf-secondary">
        Opening the draft…
      </p>
    );
  }

  const withHeight = (
    nodeId: number,
    h: { choose: number[] | null; noGround: boolean; estimated: boolean },
    next: MapDocument,
  ) => {
    apply(next);
    if (h.noGround) setMessage("No ground in the scan here. Move the node onto scanned ground.");
    else if (h.estimated)
      setMessage("Height estimated (no ground index yet). Publishing waits for the index.");
    if (h.choose !== null && h.choose.length > 1) {
      setPickLevel({
        candidates: h.choose,
        apply: (z) => {
          const n = next.nodes.find((x) => x.id === nodeId);
          if (n !== undefined)
            apply({ ...next, nodes: next.nodes.map((x) => (x.id === nodeId ? { ...x, z } : x)) });
        },
      });
    }
  };

  const onClick = (e: CanvasEvent) => {
    if (!editing && tool !== "select" && tool !== "measure") return;
    switch (tool) {
      case "select":
        setSelection(select(e.pick));
        return;
      case "add-node":
        attempt(() => {
          const added = addAt(doc, e.x, e.y, () => act.allocate(), height);
          withHeight(added.id, added.height, added.doc);
          setSelection({ kind: "node", id: added.id });
        });
        return;
      case "connect":
        if (e.pick.layer === "node" && e.pick.nodeId !== undefined) {
          const step = connectStep(doc, held, e.pick.nodeId);
          if (step.doc !== doc) apply(step.doc);
          setHeld(step.held);
        }
        return;
      case "add-note":
        attempt(() => {
          const note: DocNote = { id: uuid(), x: e.x, y: e.y, text: "Note" };
          apply(addNote(doc, note));
          setSelection({ kind: "note", id: note.id });
        });
        return;
      case "make-poi":
        if (e.pick.layer === "node" && e.pick.nodeId !== undefined) {
          const nodeId = e.pick.nodeId;
          attempt(() => {
            const id = uuid();
            apply(makePoi(doc, nodeId, id));
            setSelection({ kind: "poi", id });
          });
        }
        return;
      case "measure":
        setMeasure((m) => measureStep(m, e.x, e.y));
        return;
      default:
        return;
    }
  };

  const onDrag = (nodeId: number, x: number, y: number, phase: "move" | "end") => {
    if (phase !== "end" || !editing) return;
    const go = (confirmed: boolean) =>
      attempt(() => {
        const moved = moveTo(doc, nodeId, x, y, height, confirmed);
        withHeight(nodeId, { ...moved, estimated: ground.data === undefined }, moved.doc);
      });
    if (nodeId === 0) {
      setConfirm({
        title: "Move node 0?",
        consequence:
          "Node 0 is the robot's recovery home: it returns there after a cancelled mission or a recovery.",
        label: "Move node 0",
        run: () => go(true),
      });
    } else go(false);
  };

  const onDrawn = (kind: "wall" | "no_go" | "speed", coordinates: number[][]) =>
    attempt(() => {
      const zone =
        kind === "wall" ? wallFrom(coordinates, uuid()) : zoneFrom(coordinates, kind, uuid());
      apply(addZone(doc, zone));
      setSelection({ kind: "zone", id: zone.id });
      setTool("select");
    });

  const baseEdge = (a: number, b: number) =>
    base?.edges.find((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a));
  const compiledSpeed = (a: number, b: number) =>
    compiled?.edges.find((e) => e.a === Math.min(a, b) && e.b === Math.max(a, b))?.speed ?? null;

  const editEdge = (e: DocEdge, patch: Partial<Omit<DocEdge, "a" | "b">>) => {
    const next = () => attempt(() => apply(setEdge(doc, e.a, e.b, patch)));
    const b = baseEdge(e.a, e.b);
    if (patch.blind === true && !e.blind) {
      setConfirm({
        title: `Turn obstacle avoidance off on edge ${e.a}–${e.b}?`,
        consequence: "Obstacle avoidance is off on this edge. The robot drives it blind.",
        label: "Turn it off",
        run: next,
      });
    } else if (patch.speed != null && (b?.speed ?? 0.5) < patch.speed) {
      setConfirm({
        title: `Raise edge ${e.a}–${e.b} to ${patch.speed} m/s?`,
        consequence: `This is faster than in version ${draft.baseVersion} (${b?.speed ?? "the robot's default"} m/s).`,
        label: "Raise the speed",
        run: next,
      });
    } else next();
  };

  const toggle = (set: Set<LayerId>, id: LayerId, update: (s: Set<LayerId>) => void) => {
    const copy = new Set(set);
    if (copy.has(id)) copy.delete(id);
    else copy.add(id);
    update(copy);
  };

  const selectedNode =
    selection?.kind === "node" ? doc.nodes.find((n) => n.id === selection.id) : undefined;
  const selectedEdge =
    selection?.kind === "edge"
      ? doc.edges.find(
          (e) =>
            (e.a === selection.a && e.b === selection.b) ||
            (e.a === selection.b && e.b === selection.a),
        )
      : undefined;
  const selectedZone =
    selection?.kind === "zone" ? doc.zones.find((z) => z.id === selection.id) : undefined;
  const selectedNote =
    selection?.kind === "note" ? doc.notes.find((n) => n.id === selection.id) : undefined;
  const selectedPoi =
    selection?.kind === "poi" ? doc.pois.find((p) => p.id === selection.id) : undefined;
  const poiFindings = [...(findings?.blocking ?? []), ...(findings?.warnings ?? [])].filter((f) =>
    f.id.startsWith("poi:"),
  );

  const previous = maps.data?.maps.find((m) => m.replacedBy === mapId) ?? null;
  const published = thisMap?.versions.some((v) => (v.origin as string) === "published") ?? false;
  const baseSummary = thisMap?.versions.find((v) => v.number === draft.baseVersion);

  const publish = async (body: {
    note?: string;
    acknowledged: string[];
    oldZoneIds?: string[];
  }) => {
    await act.flush();
    const current = state.draft ?? draft;
    const requested = await editorApi.publish(siteId, mapId, {
      fencing: current.fencing,
      revision: current.revision,
      ...body,
    });
    act.markPublishing();
    for (;;) {
      await new Promise((r) => setTimeout(r, 1500));
      const p = await editorApi.publishState(siteId, requested.publishId);
      if (p.state === "committed") {
        setPublishing(false);
        // Grid warnings come from the publish job (design §5); they don't block, they are fixed next time.
        const warned = p.findings.filter((f) => f.severity === "warning");
        setMessage(
          `Published as version ${p.versionNumber ?? "?"}. Hand it to the robots from the Maps page.` +
            (warned.length === 0
              ? ""
              : ` ${warned.length} grid warning${warned.length === 1 ? "" : "s"} to check in the next draft: ${warned
                  .slice(0, 5)
                  .map((f) => f.detail)
                  .join(" ")}${warned.length > 5 ? ` and ${warned.length - 5} more.` : ""}`),
        );
        await act.reload();
        await maps.refetch();
        return;
      }
      if (p.state === "failed") {
        await act.reload();
        const nodes = (p.failureDetail as { nodes?: unknown } | null)?.nodes;
        const list =
          Array.isArray(nodes) && nodes.length > 0
            ? ` Nodes ${nodes.slice(0, 20).join(", ")}${nodes.length > 20 ? ` and ${nodes.length - 20} more` : ""}.`
            : "";
        throw new Error(`The publish failed. ${reasonText(p.failureReason ?? "unknown")}${list}`);
      }
    }
  };

  const nodeColumns: Column<DocNode>[] = [
    { key: "id", header: "Node", cell: (n) => n.id, mono: true, align: "end", width: "6rem" },
    { key: "name", header: "Name", cell: (n) => n.name ?? "" },
    {
      key: "xy",
      header: "x, y · m",
      cell: (n) => `${n.x.toFixed(2)}, ${n.y.toFixed(2)}`,
      mono: true,
      align: "end",
    },
    {
      key: "z",
      header: "Height · m",
      cell: (n) => `${n.z.toFixed(2)}${n.zSource === "ground_index" ? " (from the scan)" : ""}`,
      mono: true,
      align: "end",
    },
    { key: "dock", header: "Dock", cell: (n) => (n.id === 0 ? "Home" : n.dock ? "Dock" : "") },
    {
      key: "pick",
      header: "Actions",
      align: "end",
      cell: (n) => (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setSelection({ kind: "node", id: n.id })}
        >{`Select node ${n.id}`}</Button>
      ),
    },
  ];
  const edgeColumns: Column<DocEdge>[] = [
    { key: "edge", header: "Edge", cell: (e) => `${e.a}–${e.b}`, mono: true },
    {
      key: "speed",
      header: "Speed · m/s",
      cell: (e) => e.speed ?? "default",
      mono: true,
      align: "end",
    },
    {
      key: "file",
      header: "Written to the graph file · m/s",
      cell: (e) => compiledSpeed(e.a, e.b) ?? "",
      mono: true,
      align: "end",
    },
    { key: "blind", header: "Obstacle avoidance", cell: (e) => (e.blind ? "Off" : "On") },
    {
      key: "pick",
      header: "Actions",
      align: "end",
      cell: (e) => (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setSelection({ kind: "edge", a: e.a, b: e.b })}
        >{`Select edge ${e.a}–${e.b}`}</Button>
      ),
    },
  ];
  const zoneColumns: Column<DocZone>[] = [
    { key: "kind", header: "Kind", cell: (z) => KIND_WORD[z.kind] },
    { key: "name", header: "Name", cell: (z) => z.name ?? "" },
    {
      key: "limit",
      header: "Limit · m/s",
      cell: (z) => z.speedLimitMps ?? "",
      mono: true,
      align: "end",
    },
    {
      key: "band",
      header: "Heights · m",
      cell: (z) =>
        z.zMin === null && z.zMax === null ? "All" : `${z.zMin ?? "…"} to ${z.zMax ?? "…"}`,
      mono: true,
    },
    {
      key: "pick",
      header: "Actions",
      align: "end",
      cell: (z) => (
        <Button size="sm" variant="ghost" onClick={() => setSelection({ kind: "zone", id: z.id })}>
          {`Select ${KIND_WORD[z.kind].toLowerCase()} ${z.name ?? ""}`.trim()}
        </Button>
      ),
    },
  ];
  const noteColumns: Column<DocNote>[] = [
    { key: "text", header: "Note", cell: (n) => n.text },
    {
      key: "xy",
      header: "x, y · m",
      cell: (n) => `${n.x.toFixed(2)}, ${n.y.toFixed(2)}`,
      mono: true,
      align: "end",
    },
    {
      key: "pick",
      header: "Actions",
      align: "end",
      cell: (n) => (
        <Button size="sm" variant="ghost" onClick={() => setSelection({ kind: "note", id: n.id })}>
          Select note
        </Button>
      ),
    },
  ];

  // Design §3: only a tenant admin takes over a live lease someone else holds; a free or
  // lapsed lease anyone allowed to edit may take. Hidden, not disabled (CLAUDE.md §6).
  const leaseLive =
    draft.holder !== null &&
    draft.leaseExpiresAt !== null &&
    Date.parse(draft.leaseExpiresAt) > Date.now();
  const canTakeOver = status === "readonly" && (tenantAdmin || !leaseLive);

  const leaseLine =
    status === "editing"
      ? `You hold the draft · version ${draft.baseVersion}${draft.isRollback ? " (rolled back)" : ""}${state.saving ? " · saving…" : state.dirty ? " · unsaved changes" : " · saved"}`
      : status === "publishing"
        ? "Publishing…"
        : draft.holder !== null
          ? `${draft.holder.name ?? "Someone"} holds the draft. It's read-only for you.`
          : "Read-only.";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <p role="status" className="text-body text-hf-secondary">
          {leaseLine}
        </p>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button
            icon={Undo2}
            aria-label="Undo"
            variant="secondary"
            onClick={undo}
            {...(state.canUndo ? {} : { disabledReason: "Nothing to undo" })}
          />
          <Button
            icon={Redo2}
            aria-label="Redo"
            variant="secondary"
            onClick={redo}
            {...(state.canRedo ? {} : { disabledReason: "Nothing to redo" })}
          />
          {canTakeOver ? <Button onClick={() => void act.takeOver()}>Take over</Button> : null}
          {editing ? (
            <Button
              onClick={() =>
                setConfirm({
                  title: "Discard the draft's changes?",
                  consequence: `The draft goes back to the current version. Unsaved and saved changes since version ${draft.baseVersion} are lost.`,
                  label: "Discard changes",
                  run: () => void act.discard(),
                })
              }
            >
              Discard changes
            </Button>
          ) : null}
          {editing ? (
            <Button onClick={() => setAddingPois(true)}>Add POIs from named nodes</Button>
          ) : null}
          {editing ? (
            <Button variant="primary" onClick={() => setPublishing(true)}>
              {baseSummary?.origin === "import" ? "Publish to hand over" : "Publish"}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            icon={GitCompare}
            aria-pressed={comparing}
            onClick={() => setComparing((c) => !c)}
          >
            {comparing ? "Close comparison" : "Compare versions"}
          </Button>
          <Button
            variant="ghost"
            icon={MapIcon}
            onClick={() => void navigate({ to: `/maps/${siteId}` })}
          >
            Back to maps
          </Button>
        </div>
      </div>
      {state.problem !== null ? (
        <Notice tone={status === "readonly" ? "info" : "error"} title="The draft">
          {editorRefusalText(state.problem)}
        </Notice>
      ) : null}
      {message === null ? null : (
        <p role="status" className="text-body text-hf-primary">
          {message}
        </p>
      )}
      {removedNotice === null ? null : <Notice tone="info" title={removedNotice} />}
      <div className="flex flex-wrap gap-4">
        <section
          aria-label="Layers"
          className="flex min-w-48 flex-col gap-2 rounded-lg bg-hf-surface p-3"
        >
          <h2 className="text-h3 text-hf-primary">Layers</h2>
          {LAYERS.map((l) => (
            <div key={l.id} className="flex items-center gap-2 text-small text-hf-primary">
              <Checkbox
                aria-label={`Show ${l.label.toLowerCase()}`}
                checked={!hidden.has(l.id)}
                onCheckedChange={() => toggle(hidden, l.id, setHidden)}
              />
              <span className="flex-1">{l.label}</span>
              <Checkbox
                aria-label={`Lock ${l.label.toLowerCase()}`}
                checked={locked.has(l.id)}
                onCheckedChange={() => toggle(locked, l.id, setLocked)}
              />
            </div>
          ))}
          <p className="text-small text-hf-muted">First box: show. Second: lock.</p>
          <div className="flex flex-col gap-1">
            <MapZoneSwatch kind="no_go" />
            <MapZoneSwatch kind="speed" limitMps={0.3} />
            <MapZoneSwatch kind="wall" />
          </div>
        </section>
        <div className="flex min-w-96 flex-1 flex-col gap-2">
          <div role="toolbar" aria-label="Editing tools" className="flex flex-wrap gap-1">
            {TOOLS.map((t) => (
              <button
                key={t.id}
                type="button"
                aria-pressed={tool === t.id}
                disabled={!editing && t.id !== "select" && t.id !== "measure"}
                onClick={() => {
                  setTool(t.id);
                  setHeld(null);
                  setMeasure({ from: null, to: null });
                }}
                className={
                  tool === t.id
                    ? "h-control-sm rounded-md border border-hf-control bg-hf-accent-soft px-3 text-small font-semibold text-hf-primary"
                    : "h-control-sm rounded-md border border-hf-control bg-hf-raised px-3 text-small text-hf-primary disabled:text-hf-muted"
                }
              >
                {t.label}
              </button>
            ))}
          </div>
          {tool === "connect" && held !== null ? (
            <p className="text-small text-hf-secondary">
              Node {held} held: click the node to join it to.
            </p>
          ) : null}
          {tool === "measure" && distanceOf(measure) !== null ? (
            <p className="text-small text-hf-primary">
              Distance:{" "}
              <span className="font-data text-data">{distanceOf(measure)?.toFixed(2)} m</span>
            </p>
          ) : null}
          <EditorCanvas
            label={`Map editor canvas: ${doc.nodes.length} nodes, ${doc.edges.length} edges, ${doc.zones.length} zones`}
            grid={grid}
            doc={doc}
            tool={tool}
            selection={selection}
            hidden={hidden}
            locked={locked}
            held={held}
            measure={measure}
            outlined={outlined}
            readOnly={!editing}
            onClick={onClick}
            onDrag={onDrag}
            onDrawn={onDrawn}
          />
        </div>
        <section
          aria-label="Properties"
          className="flex w-80 flex-col gap-3 rounded-lg bg-hf-surface p-3"
        >
          <h2 className="text-h3 text-hf-primary">Properties</h2>
          {selectedNode !== undefined ? (
            <NodePanel
              node={selectedNode}
              editing={editing}
              onRename={(name) => attempt(() => apply(renameNode(doc, selectedNode.id, name)))}
              onDock={(dock) => attempt(() => apply(setDock(doc, selectedNode.id, dock)))}
              onDelete={() =>
                attempt(() => {
                  apply(deleteNode(doc, selectedNode.id));
                  setSelection(null);
                })
              }
            />
          ) : selectedEdge !== undefined ? (
            <EdgePanel
              edge={selectedEdge}
              editing={editing}
              compiledSpeed={compiledSpeed(selectedEdge.a, selectedEdge.b)}
              onEdit={(patch) => editEdge(selectedEdge, patch)}
              onDelete={() =>
                attempt(() => {
                  apply(disconnect(doc, selectedEdge.a, selectedEdge.b));
                  setSelection(null);
                })
              }
            />
          ) : selectedZone !== undefined ? (
            <ZonePanel
              zone={selectedZone}
              editing={editing}
              onEdit={(patch) => attempt(() => apply(updateZone(doc, selectedZone.id, patch)))}
              onDelete={() =>
                attempt(() => {
                  apply(deleteZone(doc, selectedZone.id));
                  setSelection(null);
                })
              }
            />
          ) : selectedPoi !== undefined ? (
            <PoiPanel
              poi={selectedPoi}
              nodes={(() => {
                const cut = new Set(islands(doc));
                const taken = new Set(
                  doc.pois.filter((p) => p.id !== selectedPoi.id).map((p) => p.nodeId),
                );
                return doc.nodes.filter((n) => !cut.has(n.id) && !taken.has(n.id));
              })()}
              types={typeList}
              findings={poiFindings.filter(
                (f) =>
                  f.id === `poi:${selectedPoi.id}` || f.id.startsWith(`poi:${selectedPoi.id}:`),
              )}
              editing={editing}
              onRename={(name) => attempt(() => apply(renamePoi(doc, selectedPoi.id, name)))}
              onMove={(nodeId) => attempt(() => apply(movePoi(doc, selectedPoi.id, nodeId)))}
              onAim={(type, steps) =>
                attempt(() => {
                  const next = setAim(doc, selectedPoi.id, type, steps);
                  apply(next);
                  const gone = removedSlots(
                    selectedPoi,
                    next.pois.find((p) => p.id === selectedPoi.id),
                  );
                  if (gone.length > 0) setRemovedNotice(removalText(gone));
                })
              }
              onTask={(edit) =>
                attempt(() => {
                  if (edit.kind === "reset") {
                    apply(resetTaskParam(doc, selectedPoi.id, edit.slot, edit.param));
                    return;
                  }
                  const view = typeList
                    .find(
                      (t) =>
                        t.id === selectedPoi.sensorPlatformType?.id &&
                        t.major === selectedPoi.sensorPlatformType.major,
                    )
                    ?.slots.find((x) => x.slot === edit.slot);
                  if (view === undefined) return;
                  apply(setTaskParam(doc, selectedPoi.id, edit.slot, edit.param, edit.value, view));
                })
              }
              onDelete={() =>
                attempt(() => {
                  apply(deletePoi(doc, selectedPoi.id));
                  setSelection(null);
                })
              }
            />
          ) : selectedNote !== undefined ? (
            <div className="flex flex-col gap-2">
              <Field label="Note">
                <TextInput
                  value={selectedNote.text}
                  {...(editing
                    ? {
                        onValueChange: (text: string) =>
                          attempt(() =>
                            apply(
                              updateNote(doc, selectedNote.id, { text: text === "" ? " " : text }),
                            ),
                          ),
                      }
                    : {})}
                />
              </Field>
              {editing ? (
                <Button
                  variant="danger"
                  onClick={() =>
                    attempt(() => {
                      apply(deleteNote(doc, selectedNote.id));
                      setSelection(null);
                    })
                  }
                >
                  Delete note
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-small text-hf-secondary">
              Select a node, an edge, a zone, a note or a POI on the map or in the tables.
            </p>
          )}
        </section>
      </div>
      {reviewId === null ? null : (
        <ReviewPanel
          siteId={siteId}
          reviewId={reviewId}
          robotName={(id) => robots.data?.items.find((r) => r.id === id)?.name ?? null}
          flush={() => act.flush()}
          onAccepted={() => act.reload()}
          onOutline={setOutlined}
          onClose={() => void navigate({ to: `/maps/${siteId}/edit`, search: {} })}
        />
      )}
      {!comparing ? null : (
        <ComparePanel
          siteId={siteId}
          versions={(thisMap?.versions ?? []).map((v) => v.number).sort((a, b) => a - b)}
          onOutline={setOutlined}
        />
      )}
      <FindingsPanel
        blocking={findings?.blocking ?? []}
        inheritable={findings?.inheritable ?? []}
        warnings={findings?.warnings ?? []}
      />
      <section aria-label="Map data" className="flex flex-col gap-2">
        <Tabs
          items={[
            { id: "nodes", label: "Nodes", count: doc.nodes.length },
            { id: "edges", label: "Edges", count: doc.edges.length },
            { id: "zones", label: "Zones", count: doc.zones.length },
            { id: "notes", label: "Notes", count: doc.notes.length },
            { id: "pois", label: "POIs", count: doc.pois.length },
          ]}
          value={tab}
          onValueChange={setTab}
        />
        {tab === "nodes" ? (
          <DataTable
            columns={nodeColumns}
            rows={doc.nodes}
            getRowId={(n) => String(n.id)}
            empty={{ icon: MapIcon, title: "No nodes" }}
          />
        ) : tab === "edges" ? (
          <DataTable
            columns={edgeColumns}
            rows={doc.edges}
            getRowId={(e) => `${e.a}-${e.b}`}
            empty={{ icon: MapIcon, title: "No edges" }}
          />
        ) : tab === "pois" ? (
          <PoiTable
            pois={doc.pois}
            findings={poiFindings}
            onSelect={(id) => setSelection({ kind: "poi", id })}
          />
        ) : tab === "zones" ? (
          <DataTable
            columns={zoneColumns}
            rows={doc.zones}
            getRowId={(z) => z.id}
            empty={{ icon: MapIcon, title: "No zones" }}
          />
        ) : (
          <DataTable
            columns={noteColumns}
            rows={doc.notes}
            getRowId={(n) => n.id}
            empty={{ icon: MapIcon, title: "No notes" }}
          />
        )}
      </section>
      <AddPoisDialog
        open={addingPois}
        onOpenChange={setAddingPois}
        candidates={poiCandidates(doc)}
        onAdd={(nodeIds) =>
          attempt(() => {
            let next = doc;
            for (const nodeId of nodeIds) next = makePoi(next, nodeId, uuid());
            apply(next);
          })
        }
      />
      <LevelPicker
        candidates={pickLevel?.candidates ?? null}
        onChoose={(z) => {
          pickLevel?.apply(z);
          setPickLevel(null);
        }}
        onCancel={() => setPickLevel(null)}
      />
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={confirm?.title ?? ""}
        consequence={confirm?.consequence ?? ""}
        confirmLabel={confirm?.label ?? "Confirm"}
        onConfirm={() => {
          confirm?.run();
          setConfirm(null);
        }}
      />
      <ConfirmDialog
        open={rollbackTo !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRollbackTo(null);
            void navigate({ to: `/maps/${siteId}/edit`, search: {} });
          }
        }}
        title={`Roll back to version ${rollbackTo ?? ""}?`}
        consequence={`Version ${rollbackTo ?? ""} is loaded into the draft, replacing its changes. Publish it to make it the next version.`}
        confirmLabel={`Load version ${rollbackTo ?? ""}`}
        onConfirm={async () => {
          if (rollbackTo !== null) await act.rollback(rollbackTo);
          setRollbackTo(null);
          void navigate({ to: `/maps/${siteId}/edit`, search: {} });
        }}
      />
      <OldZonesPublish
        siteId={siteId}
        open={publishing}
        onOpenChange={setPublishing}
        previousVersion={previous !== null && !published ? previous.currentVersion : null}
        inheritable={findings?.inheritable ?? []}
        blocking={findings?.blocking ?? []}
        summary={compiled?.summary ?? null}
        compiled={(compiled?.edges ?? []).filter(
          (e): e is typeof e & { speed: number } => e.zones.length > 0 && e.speed !== null,
        )}
        importedBase={baseSummary?.origin === "import"}
        onPublish={publish}
      />
      {state.problem instanceof ApiError && state.problem.requestId !== undefined ? (
        <p className="text-small text-hf-muted">Request {state.problem.requestId}</p>
      ) : null}
    </div>
  );
}

function OldZonesPublish(
  props: Omit<Parameters<typeof PublishDialog>[0], "oldZones"> & {
    siteId: string;
    previousVersion: number | null;
  },
) {
  const { siteId, previousVersion, ...rest } = props;
  const old = useQuery({
    queryKey: ["map-zones", siteId, previousVersion ?? 0],
    queryFn: () => editorApi.zones(siteId, previousVersion ?? 0),
    enabled: previousVersion !== null && props.open,
  });
  const oldZones: OldZone[] | null =
    previousVersion === null
      ? null
      : (old.data?.items ?? []).map((z) => ({
          id: z.id,
          label: `${KIND_WORD[z.kind]}${z.name === null ? "" : ` · ${z.name}`}`,
        }));
  return <PublishDialog {...rest} oldZones={oldZones} />;
}

function FindingsPanel({
  blocking,
  inheritable,
  warnings,
}: {
  blocking: Finding[];
  inheritable: Finding[];
  warnings: Finding[];
}) {
  const total = blocking.length + inheritable.length + warnings.length;
  return (
    <section aria-label="Findings" className="flex flex-col gap-2 rounded-lg bg-hf-surface p-3">
      <h2 className="text-h3 text-hf-primary">Findings</h2>
      {total === 0 ? <p className="text-small text-hf-secondary">Nothing found.</p> : null}
      {[
        ["Block publishing", blocking],
        ["In the base version too (acknowledge when publishing)", inheritable],
        ["Warnings", warnings],
      ].map(([title, list]) =>
        (list as Finding[]).length === 0 ? null : (
          <div key={title as string} className="flex flex-col gap-1">
            <h3 className="text-label uppercase text-hf-secondary">{title as string}</h3>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-small text-hf-primary">
              {(list as Finding[]).slice(0, 50).map((f) => (
                <li key={`${f.rule}:${f.id}`}>{f.detail}</li>
              ))}
              {(list as Finding[]).length > 50 ? (
                <li>and {(list as Finding[]).length - 50} more</li>
              ) : null}
            </ul>
          </div>
        ),
      )}
    </section>
  );
}

function NodePanel({
  node,
  editing,
  onRename,
  onDock,
  onDelete,
}: {
  node: DocNode;
  editing: boolean;
  onRename: (name: string) => void;
  onDock: (dock: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body text-hf-primary">
        Node <span className="font-data text-data">{node.id}</span>
        {node.id === 0 ? " · the robot's recovery home" : ""}
      </p>
      <p className="font-data text-data text-hf-secondary">
        x {node.x.toFixed(2)} · y {node.y.toFixed(2)} · z {node.z.toFixed(2)} m
      </p>
      <Field label="Name">
        <TextInput value={node.name ?? ""} {...(editing ? { onValueChange: onRename } : {})} />
      </Field>
      {node.id === 0 ? null : (
        <label className="flex items-center gap-2 text-body text-hf-primary">
          <Checkbox
            aria-label="Dock"
            checked={node.dock}
            onCheckedChange={(v) => editing && onDock(v)}
          />
          Dock
        </label>
      )}
      {editing && node.id !== 0 ? (
        <Button variant="danger" onClick={onDelete}>
          Delete node {node.id}
        </Button>
      ) : null}
    </div>
  );
}

function EdgePanel({
  edge,
  editing,
  compiledSpeed,
  onEdit,
  onDelete,
}: {
  edge: DocEdge;
  editing: boolean;
  compiledSpeed: number | null;
  onEdit: (patch: Partial<Omit<DocEdge, "a" | "b">>) => void;
  onDelete: () => void;
}) {
  const [speed, setSpeed] = useState(edge.speed === null ? "" : String(edge.speed));
  useEffect(() => setSpeed(edge.speed === null ? "" : String(edge.speed)), [edge.speed]);
  const parsed = num(speed);
  const speedError =
    speed.trim() !== "" && (parsed === null || parsed < 0.1 || parsed > 1)
      ? "Between 0.1 and 1.0 m/s, or empty for the robot's default"
      : undefined;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body text-hf-primary">
        Edge{" "}
        <span className="font-data text-data">
          {edge.a}–{edge.b}
        </span>
      </p>
      <Field
        label="Speed"
        unit="m/s"
        help="Empty: the robot's default"
        {...(speedError === undefined ? {} : { error: speedError })}
      >
        <TextInput value={speed} {...(editing ? { onValueChange: setSpeed } : {})} />
      </Field>
      {editing ? (
        <Button
          size="sm"
          onClick={() => speedError === undefined && onEdit({ speed: parsed })}
          {...(speedError === undefined ? {} : { disabledReason: speedError })}
        >
          Set the speed
        </Button>
      ) : null}
      <p className="text-small text-hf-primary">
        Written to the graph file:{" "}
        <span className="font-data text-data">
          {compiledSpeed === null ? "the robot's default" : `${compiledSpeed} m/s`}
        </span>
      </p>
      <label className="flex items-center gap-2 text-body text-hf-primary">
        <Checkbox
          aria-label="Obstacle avoidance off (blind)"
          checked={edge.blind}
          onCheckedChange={(v) => editing && onEdit({ blind: v })}
        />
        Obstacle avoidance off (blind)
      </label>
      <Field label="Direction" help="Planning only: not written to the robot's file">
        <Select
          options={[
            { value: "both", label: "Both ways" },
            { value: "a_to_b", label: `${edge.a} to ${edge.b}` },
            { value: "b_to_a", label: `${edge.b} to ${edge.a}` },
          ]}
          value={edge.direction}
          onValueChange={(v) => editing && onEdit({ direction: v as DocEdge["direction"] })}
        />
      </Field>
      <Field label="Cost factor" help="Planning only: not written to the robot's file">
        <TextInput
          value={edge.costFactor === null ? "" : String(edge.costFactor)}
          {...(editing
            ? {
                onValueChange: (v: string) => {
                  const c = num(v);
                  if (v === "" || (c !== null && c >= 1))
                    onEdit({ costFactor: v === "" ? null : c });
                },
              }
            : {})}
        />
      </Field>
      {editing ? (
        <Button variant="danger" onClick={onDelete}>
          Remove edge {edge.a}–{edge.b}
        </Button>
      ) : null}
    </div>
  );
}

function ZonePanel({
  zone,
  editing,
  onEdit,
  onDelete,
}: {
  zone: DocZone;
  editing: boolean;
  onEdit: (patch: Partial<Omit<DocZone, "id">>) => void;
  onDelete: () => void;
}) {
  const [limit, setLimit] = useState(zone.speedLimitMps === null ? "" : String(zone.speedLimitMps));
  useEffect(
    () => setLimit(zone.speedLimitMps === null ? "" : String(zone.speedLimitMps)),
    [zone.speedLimitMps],
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <MapZoneSwatch
          kind={zone.kind}
          {...(zone.speedLimitMps === null ? {} : { limitMps: zone.speedLimitMps })}
        />
        <p className="text-body text-hf-primary">{KIND_WORD[zone.kind]}</p>
      </div>
      <p className="text-small text-hf-secondary">{ZONE_HELP[zone.kind](zone.speedLimitMps)}</p>
      <Field label="Name">
        <TextInput
          value={zone.name ?? ""}
          {...(editing
            ? { onValueChange: (name: string) => onEdit({ name: name === "" ? null : name }) }
            : {})}
        />
      </Field>
      {zone.kind === "speed" ? (
        <>
          <Field label="Speed limit" unit="m/s">
            <TextInput value={limit} {...(editing ? { onValueChange: setLimit } : {})} />
          </Field>
          {editing ? (
            <Button
              size="sm"
              onClick={() => {
                const v = num(limit);
                if (v !== null && v > 0) onEdit({ speedLimitMps: v });
              }}
            >
              Set the limit
            </Button>
          ) : null}
        </>
      ) : null}
      <Field label="Lowest height" unit="m" help="Empty: all heights">
        <TextInput
          value={zone.zMin === null ? "" : String(zone.zMin)}
          {...(editing ? { onValueChange: (v: string) => onEdit({ zMin: num(v) }) } : {})}
        />
      </Field>
      <Field label="Highest height" unit="m" help="Empty: all heights">
        <TextInput
          value={zone.zMax === null ? "" : String(zone.zMax)}
          {...(editing ? { onValueChange: (v: string) => onEdit({ zMax: num(v) }) } : {})}
        />
      </Field>
      {editing ? (
        <Button variant="danger" onClick={onDelete}>
          Delete {KIND_WORD[zone.kind].toLowerCase()}
        </Button>
      ) : null}
    </div>
  );
}

/** The notice when an aim edit removes capture settings (F-15d TP §7). */
export function removalText(slots: string[]): string {
  return slots.length === 1
    ? `${slotLabel(slots[0] ?? "")} capture settings removed. Undo brings them back.`
    : `Capture settings for ${slots.length} sensors removed. Undo brings them back.`;
}
