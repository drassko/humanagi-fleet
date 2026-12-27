import {
  Button,
  Checkbox,
  DataTable,
  Field,
  Notice,
  Select,
  type Column,
} from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { FileDiff } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../people-api";
import {
  editorRefusalText,
  outlineKey,
  reviewApi,
  type Change,
  type ReviewView,
} from "./editor-api";

export interface ReviewPanelProps {
  siteId: string;
  reviewId: string;
  /** A robot's name, when known. */
  robotName: (robotId: string) => string | null;
  /** Called after an accept, so the editor reloads the draft. */
  onAccepted: () => Promise<void> | void;
  /** Called once the review is resolved or the person closes the panel. */
  onClose: () => void;
  /** The keys to outline on the canvas. */
  onOutline: (keys: ReadonlySet<string>) => void;
  /** Saves the person's unsaved draft edits before the review is compared. */
  flush: () => Promise<void>;
}

const SOURCE_WORD: Record<ReviewView["baseSource"], string> = {
  stamp: "named by the file's stamp",
  handover: "the version the robot was last given",
  chosen: "chosen when the file was brought back",
};

const KIND_WORD: Record<Change["kind"], string> = {
  added: "Added",
  removed: "Removed",
  moved: "Moved",
  changed: "Changed",
};

/** Why a conflict arose, in words (F-15b adds a POI's node deleted or moved by the robot). */
const CONFLICT_WORDS: Record<
  ReviewView["conflicts"][number]["reason"],
  (draft: unknown) => string
> = {
  both_changed: () => "changed on the robot and in the draft.",
  deleted_but_connected: () => "deleted by the robot, but the draft has connected it since.",
  poi_node_deleted: (draft) =>
    `deleted by the robot, but it carries POI ${(draft as { name?: string } | null)?.name ?? ""}. Move or delete the POI first.`,
  poi_node_moved: (draft) =>
    `moved or turned by the robot; it carries POI ${(draft as { name?: string } | null)?.name ?? ""}, whose aim is relative to the node.`,
};

/** A change key in words: "Node 12", "Edge 3–9", "Edge 3–9 settings", "Unknown key vendor". */
export function changeLabel(key: string): string {
  const [kind, rest = ""] = key.split(/:(.*)/s);
  switch (kind) {
    case "node":
      return `Node ${rest}`;
    case "edge":
      return `Edge ${rest.replace("-", "–")}`;
    case "settings":
      return `Edge ${rest.replace("-", "–")} speed and avoidance`;
    case "key":
      return `File key "${rest}"`;
    case "zone":
      return `Zone ${rest.slice(0, 8)}`;
    case "note":
      return `Note ${rest.slice(0, 8)}`;
    case "poi":
      return `POI ${rest.slice(0, 8)}`;
    default:
      return key;
  }
}

/**
 * A robot review (F-15a design Technical Plan §10; plan item 41): the base it
 * is compared with, the robot's changes with an accept box each, the
 * conflicts with the draft, the collisions and the ids outside the robot's
 * window. A file with no change is dismissed in one click.
 */
export function ReviewPanel({
  siteId,
  reviewId,
  robotName,
  onAccepted,
  onClose,
  onOutline,
  flush,
}: ReviewPanelProps) {
  const [flushed, setFlushed] = useState(false);
  // Saves unsaved edits once, so the comparison reads the draft the person sees.
  const flushOnce = useRef(flush);
  useEffect(() => {
    let live = true;
    void flushOnce.current().finally(() => {
      if (live) setFlushed(true);
    });
    return () => {
      live = false;
    };
  }, []);
  const review = useQuery({
    queryKey: ["robot-review", siteId, reviewId],
    queryFn: () => reviewApi.get(siteId, reviewId),
    enabled: flushed,
  });
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [choices, setChoices] = useState<Record<string, "robot" | "draft">>({});
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  const r = review.data ?? null;
  const keys = useMemo(
    () =>
      new Set(
        r === null
          ? []
          : [...r.changes.map((c) => c.key), ...r.conflicts.map((c) => c.key)].map(outlineKey),
      ),
    [r],
  );
  useEffect(() => {
    onOutline(keys);
  }, [keys, onOutline]);
  useEffect(() => () => onOutline(new Set()), [onOutline]);

  if (review.isError) {
    return (
      <Notice tone="error" title="The review didn't open">
        {editorRefusalText(review.error)}
      </Notice>
    );
  }
  if (r === null) {
    return (
      <p role="status" className="text-body text-hf-secondary">
        Comparing the robot's file with the draft…
      </p>
    );
  }

  const robot = robotName(r.robotId) ?? "The robot";
  const accepted = r.changes.filter((c) => !skipped.has(c.key));
  const blocked = r.collisions.published.length > 0;

  const accept = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const out = await reviewApi.accept(siteId, reviewId, {
        draftRevision: r.draftRevision,
        accept: accepted.map((c) => c.key),
        choices,
      });
      const renumbered = Object.entries(out.renumbered);
      setDone(
        renumbered.length === 0
          ? `${accepted.length} change${accepted.length === 1 ? "" : "s"} applied to the draft.`
          : `${accepted.length} change${accepted.length === 1 ? "" : "s"} applied. Draft nodes ${renumbered.map(([a, b]) => `${a} → ${b}`).join(", ")} got new ids.`,
      );
      await onAccepted();
      await review.refetch();
    } catch (err) {
      setProblem(err);
      if (err instanceof ApiError && err.type === "review-outdated") await review.refetch();
    } finally {
      setBusy(false);
    }
  };

  const dismiss = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const out = await reviewApi.dismiss(siteId, reviewId);
      setDone(
        out.noChange
          ? `Recorded that ${robot} holds version ${r.baseVersion}.`
          : "The robot's changes were dismissed.",
      );
      await review.refetch();
    } catch (err) {
      setProblem(err);
    } finally {
      setBusy(false);
    }
  };

  const columns: Column<Change>[] = [
    {
      key: "accept",
      header: "Apply",
      width: "4rem",
      cell: (c) => (
        <Checkbox
          aria-label={`Apply ${changeLabel(c.key)}`}
          checked={!skipped.has(c.key)}
          onCheckedChange={(on) =>
            setSkipped((s) => {
              const next = new Set(s);
              if (on) next.delete(c.key);
              else next.add(c.key);
              return next;
            })
          }
        />
      ),
    },
    { key: "what", header: "What", cell: (c) => changeLabel(c.key) },
    { key: "kind", header: "Change", cell: (c) => KIND_WORD[c.kind] },
  ];

  return (
    <section aria-label="Robot review" className="flex flex-col gap-3 rounded-lg bg-hf-surface p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-h2 text-hf-primary">{`Robot review · ${robot}`}</h2>
        <Button variant="ghost" onClick={onClose}>
          Close review
        </Button>
      </div>
      <p className="text-body text-hf-secondary">
        {`Compared with version ${r.baseVersion}, ${SOURCE_WORD[r.baseSource]}, and with the draft.`}
      </p>
      {r.baseNote === null ? null : (
        <Notice tone="info" title="Base version">
          {r.baseNote}
        </Notice>
      )}
      {r.baseSource === "chosen" ? (
        <Notice tone="info" title="Chosen base">
          Nodes added after the chosen version appear as deleted by the robot. Leave those changes
          unticked.
        </Notice>
      ) : null}
      {done === null ? null : (
        <p role="status" className="text-body text-hf-primary">
          {done}
        </p>
      )}
      {problem === null ? null : (
        <Notice
          tone="error"
          title="Not applied"
          {...(problem instanceof ApiError && problem.requestId !== undefined
            ? { requestId: problem.requestId }
            : {})}
        >
          {editorRefusalText(problem)}
        </Notice>
      )}
      {r.state !== "proposed" ? (
        <p className="text-body text-hf-secondary">{`This review was ${r.state}.`}</p>
      ) : r.noChange ? (
        <>
          <p className="text-body text-hf-primary">
            {`The robot's file has no change in meaning against version ${r.baseVersion}.`}
          </p>
          <div>
            <Button variant="primary" loading={busy} onClick={() => void dismiss()}>
              {`Confirm ${robot} holds version ${r.baseVersion}`}
            </Button>
          </div>
        </>
      ) : (
        <>
          {blocked ? (
            <Notice tone="error" title="Ids already published">
              {`The robot created node ids that a published version already uses (${r.collisions.published.join(", ")}). Give the robot the current version and capture its changes again.`}
            </Notice>
          ) : null}
          {r.collisions.draftOnly.length === 0 ? null : (
            <Notice tone="info" title="Draft nodes get new ids">
              {`The robot created ids that only the draft uses (${r.collisions.draftOnly.join(", ")}). Applying gives the draft's nodes new ids.`}
            </Notice>
          )}
          {r.outsideWindow.length === 0 ? null : (
            <Notice tone="info" title="Outside the robot's id range">
              {`Nodes ${r.outsideWindow.join(", ")} are outside the ids this robot was given. The next file it gets starts a new range.`}
            </Notice>
          )}
          <DataTable
            columns={columns}
            rows={r.changes}
            getRowId={(c) => c.key}
            empty={{ icon: FileDiff, title: "No changes apart from the conflicts below" }}
          />
          {r.conflicts.length === 0 ? null : (
            <section aria-label="Conflicts" className="flex flex-col gap-2">
              <h3 className="text-h3 text-hf-primary">Conflicts with the draft</h3>
              {r.conflicts.map((c) => (
                <div
                  key={c.key}
                  className="flex flex-wrap items-center gap-2 text-body text-hf-primary"
                >
                  <span className="flex-1">
                    {changeLabel(c.key)}: {CONFLICT_WORDS[c.reason](c.draft)}
                  </span>
                  <div className="min-w-48">
                    <Field label={`Choice for ${changeLabel(c.key)}`}>
                      <Select
                        options={[
                          { value: "draft", label: "Keep the draft's" },
                          { value: "robot", label: "Take the robot's" },
                        ]}
                        value={choices[c.key] ?? "draft"}
                        onValueChange={(v) =>
                          setChoices((x) => ({ ...x, [c.key]: v === "robot" ? "robot" : "draft" }))
                        }
                      />
                    </Field>
                  </div>
                </div>
              ))}
            </section>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              loading={busy}
              onClick={() => void accept()}
              {...(blocked
                ? { disabledReason: "Ids already published block applying" }
                : accepted.length === 0 && Object.values(choices).every((v) => v !== "robot")
                  ? { disabledReason: "Tick a change to apply" }
                  : {})}
            >
              {`Apply ${accepted.length} change${accepted.length === 1 ? "" : "s"} to the draft`}
            </Button>
            <Button onClick={() => void dismiss()} {...(busy ? { disabledReason: "Working" } : {})}>
              Dismiss the robot's changes
            </Button>
          </div>
        </>
      )}
    </section>
  );
}
