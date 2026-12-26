import { Button, Checkbox, Dialog, Field, Notice, TextInput } from "@humanagi/design-system";
import { identityOf, type CompileResult, type Finding } from "@humanagi/shared/maps/editor";
import { useEffect, useState } from "react";
import { ApiError } from "../../people-api";
import { editorRefusalText, Refused } from "./editor-api";

export interface OldZone {
  id: string;
  label: string;
}

export interface PublishDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Findings the base version had too: each must be acknowledged. */
  inheritable: Finding[];
  /** Blocking findings: Publish stays disabled while any remains. */
  blocking: Finding[];
  summary: CompileResult["summary"] | null;
  compiled: { a: number; b: number; speed: number }[];
  /** After a re-map: the old Map's zones to acknowledge before the first publish (design §12). */
  oldZones: OldZone[] | null;
  /** The base is an imported version: publishing is what makes the map ready to hand over. */
  importedBase: boolean;
  onPublish: (body: {
    note?: string;
    acknowledged: string[];
    oldZoneIds?: string[];
  }) => Promise<void>;
}

/**
 * The publish dialog (F-15a design §8, §13; plan item 33): a change note, the
 * summary (every blind edge, every raised speed, every compiled speed), the
 * inherited findings to acknowledge one by one, and after a re-map the old
 * Map's zones. Publish is disabled, with its reason, while a finding blocks.
 */
export function PublishDialog(props: PublishDialogProps) {
  const {
    open,
    onOpenChange,
    inheritable,
    blocking,
    summary,
    compiled,
    oldZones,
    importedBase,
    onPublish,
  } = props;
  const [note, setNote] = useState("");
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [oldAcked, setOldAcked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  useEffect(() => {
    if (open) {
      setAcked(new Set());
      setOldAcked(false);
      setFailure(null);
    }
  }, [open]);

  const missing = inheritable.filter((f) => !acked.has(identityOf(f))).length;
  const reason =
    blocking.length > 0
      ? `${blocking.length} finding${blocking.length === 1 ? "" : "s"} block publishing. Fix them in the draft.`
      : missing > 0
        ? `Acknowledge the ${missing} inherited finding${missing === 1 ? "" : "s"} first`
        : oldZones !== null && oldZones.length > 0 && !oldAcked
          ? "Acknowledge the old map's zones first"
          : undefined;

  const publish = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await onPublish({
        ...(note.trim() === "" ? {} : { note: note.trim() }),
        acknowledged: inheritable.map(identityOf),
        ...(oldZones === null ? {} : { oldZoneIds: oldZones.map((z) => z.id) }),
      });
    } catch (err) {
      setFailure(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={importedBase ? "Publish to hand over" : "Publish the draft"}
      description={
        importedBase
          ? "An imported version can't be given to a robot. Publishing makes the next version, which can."
          : "The draft becomes the map's next version. Robots get it only when you hand it to them."
      }
      dismissible={!busy}
      footer={
        <>
          <Button
            onClick={() => onOpenChange(false)}
            {...(busy ? { disabledReason: "Publishing" } : {})}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void publish()}
            {...(reason === undefined ? {} : { disabledReason: reason })}
          >
            {importedBase ? "Publish to hand over" : "Publish"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label="Change note" help="Optional; shown in the version list">
          <TextInput value={note} onValueChange={setNote} placeholder="Slowed the loading bay" />
        </Field>
        {summary === null ? null : (
          <section aria-label="What the robots get" className="flex flex-col gap-2">
            <h3 className="text-h3 text-hf-primary">What the robots get</h3>
            <p className="text-small text-hf-secondary">
              {summary.compiledEdges} edge{summary.compiledEdges === 1 ? "" : "s"} slowed by speed
              zones. Walls and no-go zones aren't sent to the robot; the route graph avoids them.
            </p>
            {compiled.length === 0 ? null : (
              <p className="text-small text-hf-primary">
                Written to the graph file:{" "}
                <span className="font-data text-data">
                  {compiled.map((e) => `${e.a}–${e.b} ${e.speed} m/s`).join(", ")}
                </span>
              </p>
            )}
            {summary.blindEdges.length === 0 ? null : (
              <p className="text-small text-hf-primary">
                Obstacle avoidance is off on:{" "}
                <span className="font-data text-data">
                  {summary.blindEdges.map(([a, b]) => `${a}–${b}`).join(", ")}
                </span>
              </p>
            )}
            {summary.speedsRaised.length === 0 ? null : (
              <p className="text-small text-hf-primary">
                Faster than the base version:{" "}
                <span className="font-data text-data">
                  {summary.speedsRaised
                    .map((e) => `${e.a}–${e.b} ${e.from ?? "default"} → ${e.to ?? "default"} m/s`)
                    .join(", ")}
                </span>
              </p>
            )}
          </section>
        )}
        {blocking.length === 0 ? null : (
          <Notice tone="error" title="Findings block publishing">
            <ul className="flex list-disc flex-col gap-1 pl-4">
              {blocking.map((f) => (
                <li key={identityOf(f)}>{f.detail}</li>
              ))}
            </ul>
          </Notice>
        )}
        {inheritable.length === 0 ? null : (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-h3 text-hf-primary">Findings the base version had too</legend>
            <p className="text-small text-hf-secondary">
              They don't block, but each needs your acknowledgement.
            </p>
            {inheritable.map((f) => {
              const id = identityOf(f);
              return (
                <label key={id} className="flex items-center gap-2 text-body text-hf-primary">
                  <Checkbox
                    aria-label={`Acknowledge: ${f.detail}`}
                    checked={acked.has(id)}
                    onCheckedChange={(next) =>
                      setAcked((s) => {
                        const copy = new Set(s);
                        if (next) copy.add(id);
                        else copy.delete(id);
                        return copy;
                      })
                    }
                  />
                  {f.detail}
                </label>
              );
            })}
          </fieldset>
        )}
        {oldZones === null || oldZones.length === 0 ? null : (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-h3 text-hf-primary">Zones of the replaced map</legend>
            <p className="text-small text-hf-secondary">
              They stayed on the old map. Robots on this map drive without them until you redraw
              what still applies.
            </p>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-body text-hf-primary">
              {oldZones.map((z) => (
                <li key={z.id}>{z.label}</li>
              ))}
            </ul>
            <label className="flex items-center gap-2 text-body text-hf-primary">
              <Checkbox
                aria-label="I've redrawn the zones that still apply"
                checked={oldAcked}
                onCheckedChange={setOldAcked}
              />
              I've redrawn the zones that still apply
            </label>
          </fieldset>
        )}
        {failure === null ? null : (
          <Notice
            tone="error"
            title="Not published"
            {...(failure instanceof ApiError && failure.requestId !== undefined
              ? { requestId: failure.requestId }
              : {})}
          >
            {editorRefusalText(failure)}
            {failure instanceof Refused && failure.reasons.length > 0 ? (
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {failure.reasons.map((r) => (
                  <li key={`${r.code}-${r.detail}`}>{r.detail}</li>
                ))}
              </ul>
            ) : null}
          </Notice>
        )}
      </div>
    </Dialog>
  );
}
