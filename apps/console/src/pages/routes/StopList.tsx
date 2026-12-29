import { Button } from "@humanagi/design-system";
import { ArrowDown, ArrowUp, X } from "lucide-react";

export interface StopRow {
  poiId: string;
  name: string;
  nodeId: number | null;
  /** The leg arriving at this stop changed on the current map version. */
  changed: boolean;
}

/**
 * The stop list (F-17a TP §7; plan item 19): the route's POI stops in order,
 * with move-up, move-down and remove on each row (the keyboard equivalent of
 * dragging on the map).
 */
export function StopList({
  stops,
  disabled,
  mapVersion = null,
  selected,
  onSelect,
  onMove,
  onRemove,
}: {
  stops: readonly StopRow[];
  disabled: boolean;
  /** The map version a changed leg is marked against. */
  mapVersion?: number | null;
  selected: number | null;
  onSelect: (index: number) => void;
  onMove: (index: number, by: -1 | 1) => void;
  onRemove: (index: number) => void;
}) {
  return (
    <section aria-label="Stops" className="flex flex-col gap-2">
      <h2 className="text-h3 text-hf-primary">Stops</h2>
      {stops.length === 0 ? (
        <p className="text-small text-hf-muted">Pick POIs on the map or from the list.</p>
      ) : (
        <ol className="flex flex-col gap-1">
          {stops.map((s, i) => (
            <li
              key={s.poiId}
              className={`flex items-center gap-2 rounded-md px-2 py-1 ${selected === i ? "bg-hf-accent-soft" : ""}`}
            >
              <button
                type="button"
                className="flex-1 text-left text-body text-hf-primary"
                aria-current={selected === i ? "true" : undefined}
                onClick={() => onSelect(i)}
              >
                <span className="font-data text-data text-hf-secondary">{i + 1}.</span> {s.name}
                {s.changed ? (
                  <span className="ml-2 text-small text-hf-secondary">
                    {`Leg ${i + 1} changed on version ${mapVersion ?? ""}`}
                  </span>
                ) : null}
              </button>
              {disabled ? null : (
                <>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={ArrowUp}
                    aria-label={`Move ${s.name} up`}
                    onClick={() => onMove(i, -1)}
                    {...(i === 0 ? { disabledReason: "Already first" } : {})}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={ArrowDown}
                    aria-label={`Move ${s.name} down`}
                    onClick={() => onMove(i, 1)}
                    {...(i === stops.length - 1 ? { disabledReason: "Already last" } : {})}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={X}
                    aria-label={`Remove ${s.name}`}
                    onClick={() => onRemove(i)}
                  />
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
