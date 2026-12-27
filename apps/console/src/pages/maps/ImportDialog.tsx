import {
  Button,
  Checkbox,
  Dialog,
  Field,
  FileInput,
  Notice,
  ProgressBar,
  Select,
} from "@humanagi/design-system";
import { useEffect, useRef, useState } from "react";
import { ApiError } from "../people-api";
import {
  FileRefused,
  IMPORT_POLL_MS,
  ImportRefused,
  mapsApi,
  mapsRefusalText,
  prepareGraph,
  prepareImport,
  reasonText,
  uploadCloud,
  type Finding,
  type ImportBody,
  type ImportState,
} from "./maps-api";
import { call } from "../people-api";
import { robotsApi } from "../robots/robots-api";
import { editorApi, Refused, reviewApi } from "./editor/editor-api";
import { useQuery } from "@tanstack/react-query";

type Stage =
  | { kind: "choosing" }
  | { kind: "hashing"; share: number }
  | { kind: "gate"; body: ImportBody; counts: RemapCounts }
  | { kind: "uploading"; share: number }
  | { kind: "verifying" }
  | { kind: "reviewing" }
  | { kind: "committed"; version: number | null; warnings: Finding[] }
  | { kind: "failed"; reason: string; detail: unknown }
  | { kind: "refused"; reasons: Finding[]; requestId?: string }
  | { kind: "error"; error: unknown };

/** F-15a (design §12): what stays behind on the replaced Map. */
export interface RemapCounts {
  mapId: string;
  zones: number;
  docks: number;
  notes: number;
  /** F-15b: the POIs that stay behind. */
  pois: number;
}

/** The site's current Map, its current version and its base's SHA-256 (the re-map gate's comparison). */
export interface CurrentMapRef {
  mapId: string;
  versionNumber: number;
  baseSha256: string;
}

export interface ImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  siteId: string;
  siteName: string;
  /** Called when an import ends committed, so the page reloads its maps. */
  onCommitted: () => void;
  /** F-15a: the site's current Map, for the re-map gate; null when the site has none. */
  current?: CurrentMapRef | null;
  /** F-15a P5: the current Map's version numbers, for a review's chosen base. */
  versions?: number[];
  /** F-15a P5: called with a robot review's id once "Robot graph only" brought it back. */
  onReview?: (reviewId: string) => void;
}

type Mode = "files" | "robot";

const ACTIVE: Stage["kind"][] = ["hashing", "uploading", "verifying", "reviewing"];

/**
 * Imports a robot's point cloud and pose graph (F-13 design §2, §10): the
 * header check and the SHA-256 in the browser, the request, the signed upload
 * with its progress, then the worker's verification, polled every 2 s.
 */
export function ImportDialog({
  open,
  onOpenChange,
  siteId,
  siteName,
  onCommitted,
  current = null,
  versions = [],
  onReview,
}: ImportDialogProps) {
  const [mode, setMode] = useState<Mode>("files");
  const [robotId, setRobotId] = useState<string | null>(null);
  const [baseVersion, setBaseVersion] = useState<number | null>(null);
  const [baseRequired, setBaseRequired] = useState(false);
  const [switched, setSwitched] = useState(false);
  const robots = useQuery({
    queryKey: ["robots", siteId],
    queryFn: () => robotsApi.list(siteId),
    enabled: open && mode === "robot",
  });
  const [understood, setUnderstood] = useState(false);
  const [pcd, setPcd] = useState<File | null>(null);
  const [graph, setGraph] = useState<File | null>(null);
  const [fileError, setFileError] = useState<FileRefused | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: "choosing" });
  const awaitingUpload = useRef<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reset = () => {
    setPcd(null);
    setGraph(null);
    setFileError(null);
    setStage({ kind: "choosing" });
    awaitingUpload.current = null;
    setMode("files");
    setRobotId(null);
    setBaseVersion(null);
    setBaseRequired(false);
    setSwitched(false);
  };

  const close = (next: boolean) => {
    if (next) return onOpenChange(true);
    // An import recorded but never uploaded is cancelled, so the site is free again.
    const pending = awaitingUpload.current;
    if (pending !== null) void mapsApi.cancelImport(siteId, pending).catch(() => undefined);
    reset();
    onOpenChange(false);
  };

  const poll = async (importId: string): Promise<ImportState> => {
    for (;;) {
      const state = await mapsApi.importState(siteId, importId);
      if (state.state !== "awaiting_upload" && state.state !== "verifying") return state;
      await new Promise((r) => setTimeout(r, IMPORT_POLL_MS));
      if (!alive.current) return state;
    }
  };

  /** F-15a: the zones, extra docks and notes of the current version that a new cloud leaves behind. */
  const remapCounts = async (ref: CurrentMapRef): Promise<RemapCounts> => {
    const [zones, notes, pois, graphRead] = await Promise.all([
      editorApi.zones(siteId, ref.versionNumber),
      editorApi.notes(siteId, ref.versionNumber),
      editorApi.pois(siteId, ref.versionNumber),
      call<{ nodes: { id: number; dock?: boolean }[] }>(
        `/v1/sites/${siteId}/map-versions/${ref.versionNumber}/graph`,
      ),
    ]);
    return {
      mapId: ref.mapId,
      zones: zones.items.length,
      notes: notes.items.length,
      docks: graphRead.nodes.filter((n) => n.dock === true).length,
      pois: pois.items.length,
    };
  };

  const start = async () => {
    if (pcd === null || graph === null) return;
    setFileError(null);
    try {
      setStage({ kind: "hashing", share: 0 });
      const body = await prepareImport(pcd, graph, (share) => setStage({ kind: "hashing", share }));
      if (current !== null && body.pcd.sha256 !== current.baseSha256) {
        const counts = await remapCounts(current);
        // F-15a §12: also when the current Map's draft holds saved, unpublished edits,
        // which the import's commit discards.
        const edited = await editorApi
          .getDraft(siteId, current.mapId)
          .then((d) => d.state === "editing" && (d.revision > 1 || d.isRollback))
          .catch(() => false);
        if (counts.zones + counts.docks + counts.notes + counts.pois > 0 || edited) {
          setUnderstood(false);
          setStage({ kind: "gate", body, counts });
          return;
        }
      }
      await proceed(body, null);
    } catch (err) {
      fail(err);
    }
  };

  const fail = (err: unknown) => {
    if (err instanceof FileRefused) {
      setFileError(err);
      setStage({ kind: "choosing" });
    } else if (
      err instanceof ImportRefused &&
      current !== null &&
      err.reasons.some((r) => r.code === "use_robot_review")
    ) {
      // The current Map's cloud: the robot's graph is reviewed onto the draft (design §10).
      setMode("robot");
      setSwitched(true);
      setStage({ kind: "choosing" });
    } else if (err instanceof ImportRefused) {
      setStage({
        kind: "refused",
        reasons: err.reasons,
        ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
      });
    } else {
      setStage({ kind: "error", error: err });
    }
  };

  const proceed = async (body: ImportBody, remap: RemapCounts | null) => {
    if (pcd === null) return;
    try {
      const created = await mapsApi.startImport(siteId, body, remap);
      if (created.upload !== null) {
        awaitingUpload.current = created.importId;
        setStage({ kind: "uploading", share: 0 });
        await uploadCloud(created.upload, pcd, (share) => setStage({ kind: "uploading", share }));
      }
      await mapsApi.markUploaded(siteId, created.importId);
      awaitingUpload.current = null;
      setStage({ kind: "verifying" });
      const ended = await poll(created.importId);
      if (ended.state === "committed") {
        setStage({ kind: "committed", version: ended.versionNumber, warnings: created.warnings });
        onCommitted();
      } else {
        setStage({
          kind: "failed",
          reason: ended.failureReason ?? ended.state,
          detail: ended.failureDetail,
        });
      }
    } catch (err) {
      fail(err);
    }
  };

  /** "Robot graph only" (design §10): the robot's changed graph becomes a review. */
  const review = async () => {
    if (graph === null || robotId === null) return;
    setFileError(null);
    try {
      setStage({ kind: "reviewing" });
      const file = await prepareGraph(graph);
      const created = await reviewApi.create(
        siteId,
        robotId,
        file,
        baseRequired && baseVersion !== null ? baseVersion : undefined,
      );
      reset();
      onOpenChange(false);
      onReview?.(created.id);
    } catch (err) {
      if (err instanceof Refused && err.reasons.some((r) => r.code === "base_required")) {
        setBaseRequired(true);
        setBaseVersion((v) => v ?? current?.versionNumber ?? versions[versions.length - 1] ?? null);
        setStage({ kind: "choosing" });
      } else if (err instanceof Refused && err.reasons.length > 0) {
        setStage({
          kind: "refused",
          reasons: err.reasons,
          ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
        });
      } else {
        fail(err);
      }
    }
  };

  const busy = ACTIVE.includes(stage.kind);
  const finished = stage.kind === "committed";
  const gate = stage.kind === "gate" ? stage : null;
  const footer =
    gate !== null ? (
      <>
        <Button onClick={() => close(false)}>Cancel</Button>
        <Button
          variant="primary"
          onClick={() => void proceed(gate.body, gate.counts)}
          {...(understood ? {} : { disabledReason: "Confirm what stays behind first" })}
        >
          Replace the map
        </Button>
      </>
    ) : mode === "robot" ? (
      <>
        <Button
          onClick={() => close(false)}
          {...(busy ? { disabledReason: "The file is being checked" } : {})}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={() => void review()}
          loading={busy}
          {...(robotId === null
            ? { disabledReason: "Choose the robot first" }
            : graph === null
              ? { disabledReason: "Choose the robot's graph file first" }
              : {})}
        >
          Review the robot's changes
        </Button>
      </>
    ) : finished ? (
      <Button variant="primary" onClick={() => close(false)}>
        Done
      </Button>
    ) : (
      <>
        <Button
          onClick={() => close(false)}
          {...(busy ? { disabledReason: "The import is running" } : {})}
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          onClick={() => void start()}
          loading={busy}
          {...(pcd === null || graph === null ? { disabledReason: "Choose both files first" } : {})}
        >
          Import map
        </Button>
      </>
    );

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      title={`Import a map at ${siteName}`}
      description={
        mode === "robot"
          ? "A robot's changed pose graph (.json) for the current map. Its changes are reviewed onto the draft, not imported."
          : "The robot's point cloud (.pcd) and its pose graph (.json), as the mapping run saved them."
      }
      dismissible={!busy}
      footer={footer}
    >
      <div className="flex flex-col gap-4">
        {current === null ? null : (
          <div role="group" aria-label="What to bring back" className="flex flex-wrap gap-1">
            {(
              [
                ["files", "Point cloud and graph"],
                ["robot", "Robot graph only"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={mode === id}
                disabled={busy}
                onClick={() => {
                  setMode(id);
                  setStage({ kind: "choosing" });
                }}
                className={
                  mode === id
                    ? "h-control-sm rounded-md border border-hf-control bg-hf-accent-soft px-3 text-small font-semibold text-hf-primary"
                    : "h-control-sm rounded-md border border-hf-control bg-hf-raised px-3 text-small text-hf-primary"
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {mode === "robot" && switched ? (
          <Notice tone="info" title="This point cloud is the current map's">
            A robot's changed graph is reviewed onto the draft. Choose the robot it came from.
          </Notice>
        ) : null}
        {mode === "robot" ? (
          <Field label="Robot">
            <Select
              options={(robots.data?.items ?? []).map((r) => ({ value: r.id, label: r.name }))}
              value={robotId}
              onValueChange={setRobotId}
              placeholder="Choose the robot"
            />
          </Field>
        ) : null}
        {mode === "robot" && baseRequired ? (
          <>
            <Field label="Copied from version">
              <Select
                options={versions.map((n) => ({ value: String(n), label: `Version ${n}` }))}
                value={baseVersion === null ? null : String(baseVersion)}
                onValueChange={(v) => setBaseVersion(Number(v))}
              />
            </Field>
            <Notice tone="info" title="The file has no platform stamp">
              The robot was never given a version from the platform. Choose the version it was
              copied from. Nodes added after that version appear as deleted by the robot.
            </Notice>
          </>
        ) : null}
        {mode === "robot" ? null : (
          <Field
            label="Point cloud"
            help="PCD v0.7, binary, x y z"
            {...(fileError?.file === "pcd" ? { error: fileError.message } : {})}
          >
            <FileInput
              value={pcd}
              onValueChange={setPcd}
              accept=".pcd"
              chooseLabel="Choose point cloud"
            />
          </Field>
        )}
        <Field
          label="Pose graph"
          help="The robot's graph file, at most 4 MiB"
          {...(fileError?.file === "graph" ? { error: fileError.message } : {})}
        >
          <FileInput
            value={graph}
            onValueChange={setGraph}
            accept=".json,application/json"
            chooseLabel="Choose pose graph"
          />
        </Field>
        {gate === null ? null : (
          <Notice tone="info" title="This point cloud replaces the current map">
            <p>
              {`The current map's ${gate.counts.zones} zone${gate.counts.zones === 1 ? "" : "s"}, ${gate.counts.docks} dock${gate.counts.docks === 1 ? "" : "s"}, ${gate.counts.notes} note${gate.counts.notes === 1 ? "" : "s"} and ${gate.counts.pois} POI${gate.counts.pois === 1 ? "" : "s"} stay on the old map, and its draft's unpublished edits are lost.`}{" "}
              Robots on the new map drive without those limits until you redraw them and publish.
            </p>
            <label className="mt-2 flex items-center gap-2">
              <Checkbox
                aria-label="I understand what stays behind"
                checked={understood}
                onCheckedChange={setUnderstood}
              />
              I understand what stays behind
            </label>
          </Notice>
        )}
        <StageView stage={stage} />
      </div>
    </Dialog>
  );
}

function StageView({ stage }: { stage: Stage }) {
  switch (stage.kind) {
    case "choosing":
    case "gate":
      return null;
    case "hashing":
      return (
        <ProgressBar
          label="Checking the point cloud"
          value={Math.round(stage.share * 100)}
          max={100}
        />
      );
    case "uploading":
      return (
        <ProgressBar
          label="Uploading the point cloud"
          value={Math.round(stage.share * 100)}
          max={100}
        />
      );
    case "reviewing":
      return (
        <p role="status" className="text-body text-hf-secondary">
          Checking the robot's graph file…
        </p>
      );
    case "verifying":
      return (
        <p role="status" className="text-body text-hf-secondary">
          The platform is verifying the point cloud and the graph. This takes up to a few minutes.
        </p>
      );
    case "committed":
      return (
        <Notice tone="info" title={`Map imported as version ${stage.version ?? "?"}`}>
          {stage.warnings.length === 0
            ? "It is now the site's current map."
            : `It is now the site's current map, with ${stage.warnings.length} warning${stage.warnings.length === 1 ? "" : "s"}, listed on the page.`}
        </Notice>
      );
    case "failed":
      return (
        <Notice tone="error" title="Map not imported">
          {reasonText(stage.reason)}
          {failedNodes(stage.detail)}
        </Notice>
      );
    case "refused":
      return (
        <Notice
          tone="error"
          title="Map not imported"
          {...(stage.requestId === undefined ? {} : { requestId: stage.requestId })}
        >
          <ul className="flex list-disc flex-col gap-1 pl-4">
            {stage.reasons.map((r) => (
              <li key={`${r.code}-${r.detail}`}>
                {reasonText(r.code, r.detail)}
                {r.nodes === undefined || r.nodes.length === 0 ? null : (
                  <span className="font-data text-data">
                    {" "}
                    Nodes {r.nodes.slice(0, 20).join(", ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </Notice>
      );
    case "error":
      return (
        <Notice
          tone="error"
          title="Map not imported"
          {...(stage.error instanceof ApiError && stage.error.requestId !== undefined
            ? { requestId: stage.error.requestId }
            : {})}
        >
          {mapsRefusalText(stage.error)}
        </Notice>
      );
  }
}

function failedNodes(detail: unknown) {
  const nodes = (detail as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  return (
    <span className="font-data text-data">
      {" "}
      Nodes {nodes.slice(0, 20).join(", ")}
      {nodes.length > 20 ? ` and ${nodes.length - 20} more` : ""}
    </span>
  );
}
