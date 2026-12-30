import { Button } from "@humanagi/design-system";
import { useEffect } from "react";
import type { Comparison } from "./compare";
import { lengthText, timeText } from "./routes-api";

/**
 * The compare list (F-17b TP §10): stops added, removed and moved; distance and
 * time for both; the legs that differ. The map shows the version dashed beside
 * the draft, with a legend, when both are on the same Map. Read-only; Escape or
 * "Close compare" closes it.
 */
export function ComparePanel({
  comparison,
  versionNumber,
  mapVersion,
  name,
  onClose,
}: {
  comparison: Comparison;
  versionNumber: number;
  /** The current map version, for "time on v{n} unavailable". */
  mapVersion: number | null;
  /** A stop's name by POI id ("start" and "end" for the docks). */
  name: (id: string) => string;
  onClose: () => void;
}) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  const c = comparison;
  const r = `r${versionNumber}`;
  const list = (title: string, ids: string[]) =>
    ids.length === 0 ? null : (
      <p className="text-small text-hf-primary">
        {title}: {ids.map(name).join(", ")}
      </p>
    );
  return (
    <section
      aria-label={`Compare with ${r}`}
      className="flex flex-col gap-2 rounded-lg bg-hf-raised p-3"
    >
      <h2 className="text-h3 text-hf-primary">Compare with {r}</h2>
      {c.mapReplaced ? (
        <p className="text-small text-hf-secondary">{r} was planned on a replaced Map.</p>
      ) : (
        <p className="text-small text-hf-secondary">
          <span aria-hidden="true">━</span> Draft · <span aria-hidden="true">┅</span> {r} (dashed)
        </p>
      )}
      {list("Added", c.added)}
      {list("Removed", c.removed)}
      {list("Moved", c.moved)}
      {c.added.length + c.removed.length + c.moved.length === 0 ? (
        <p className="text-small text-hf-primary">The same stops in the same order.</p>
      ) : null}
      <p className="text-small text-hf-primary">
        Distance: draft <span className="font-data text-data">{lengthText(c.lengthM.draft)}</span>,{" "}
        {r} <span className="font-data text-data">{lengthText(c.lengthM.version)}</span>
      </p>
      {c.mapReplaced ? null : (
        <p className="text-small text-hf-primary">
          Travel time: draft <span className="font-data text-data">{timeText(c.timeS.draft)}</span>,{" "}
          {r}{" "}
          {c.timeS.version !== null ? (
            <span className="font-data text-data">{timeText(c.timeS.version)}</span>
          ) : (
            <span className="text-hf-secondary">
              {c.timeS.unavailable === "needs re-plan"
                ? `time on v${mapVersion ?? "—"} unavailable: needs re-plan`
                : "time unavailable"}
            </span>
          )}
        </p>
      )}
      {c.legs.length === 0 ? null : (
        <ul className="flex flex-col gap-1 text-small text-hf-primary">
          {c.legs.map((l) => (
            <li key={`${l.from}>${l.to}`}>
              {`Leg ${name(l.from)} → ${name(l.to)}: `}
              {l.kind === "changed" ? "path changed" : "via-points changed, same path"}
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button variant="ghost" onClick={onClose}>
          Close compare
        </Button>
      </div>
    </section>
  );
}
