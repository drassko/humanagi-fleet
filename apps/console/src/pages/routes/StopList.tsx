import { Button } from "@humanagi/design-system";
import type { Edit, Target } from "@humanagi/shared/routes";
import { ArrowDown, ArrowUp, GripVertical, Lock, LockOpen, MapPin, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export interface ViaChip {
  nodeId: number;
  /** "Door D-4 (node 37)", or "node 37" without a name. */
  label: string;
}

export interface StopRow {
  poiId: string;
  name: string;
  nodeId: number | null;
  /** The leg arriving at this stop changed on the current map version. */
  changed: boolean;
  /** F-17b: the leg into this stop is locked; its via-points (TP §10). */
  locked?: boolean;
  via?: ViaChip[];
  /** The stop heading in degrees (0–359), from the POI's node; null when unknown. */
  heading?: number | null;
  /** Why a plan left this stop's chain out ("Not planned: …"), from `doc.plan`. */
  notPlanned?: string | null;
  /** This row heads a chain of two or more: dragging it drags the block. */
  chainHead?: boolean;
}

export interface EndRow {
  name: string;
  locked: boolean;
  via: ViaChip[];
}

/**
 * The stop list (F-17a TP §7; F-17b TP §10): the route's POI stops in order.
 * Move up and down on each row (the keyboard way to reorder), and drag on the
 * grip with pointer or touch, built on Pointer Events with no other dependency;
 * a chain's head drags the whole block. Each row locks its leg, lists its
 * via-points with a remove button, and offers "Add via-point"; the End row does
 * the same for the leg into the end dock.
 */
export function StopList({
  stops,
  end = null,
  disabled,
  mapVersion = null,
  selected,
  onSelect,
  onMove,
  onRemove,
  onEdit,
  onAddVia,
  onDrop,
}: {
  stops: readonly StopRow[];
  /** The leg into the end dock (F-17b); null before both docks are chosen. */
  end?: EndRow | null;
  disabled: boolean;
  /** The map version a changed leg is marked against. */
  mapVersion?: number | null;
  selected: number | null;
  onSelect: (index: number) => void;
  onMove: (index: number, by: -1 | 1) => void;
  onRemove: (index: number) => void;
  /** F-17b: an intent edit (lock, via-point removal). */
  onEdit?: (edit: Edit) => void;
  /** F-17b: arms "Add via-point" for the leg into a stop or the end. */
  onAddVia?: (target: Target) => void;
  /** F-17b: a drag ended: move row `from` (or its chain) so it lands at `to`. */
  onDrop?: (from: number, to: number) => void;
}) {
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    if (dragging === null) return;
    const rowAt = (x: number, y: number): number | null => {
      const el = document.elementFromPoint(x, y)?.closest("[data-stop-index]");
      const index = el?.getAttribute("data-stop-index");
      return index === null || index === undefined ? null : Number(index);
    };
    const moveTo = (e: PointerEvent) => setOver(rowAt(e.clientX, e.clientY));
    const up = (e: PointerEvent) => {
      const to = rowAt(e.clientX, e.clientY);
      const from = dragging;
      setDragging(null);
      setOver(null);
      if (to !== null && to !== from) onDrop?.(from, to);
    };
    window.addEventListener("pointermove", moveTo);
    window.addEventListener("pointerup", up, { once: true });
    return () => {
      window.removeEventListener("pointermove", moveTo);
      window.removeEventListener("pointerup", up);
    };
  }, [dragging, onDrop]);

  const legControls = (target: Target, name: string, locked: boolean, via: ViaChip[]) =>
    disabled ? (
      locked || via.length > 0 ? (
        <span className="text-small text-hf-secondary">
          {locked ? "Locked" : ""}
          {via.length > 0 ? ` · via ${via.map((v) => v.label).join(", ")}` : ""}
        </span>
      ) : null
    ) : (
      <div className="flex flex-wrap items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          icon={locked ? Lock : LockOpen}
          aria-label={locked ? `Unlock the leg to ${name}` : `Lock the leg to ${name}`}
          onClick={() => onEdit?.({ kind: "setLock", target, on: !locked })}
        />
        {via.map((v, k) => (
          <span
            key={`${v.nodeId}-${k}`}
            className="inline-flex items-center gap-1 rounded-sm bg-hf-raised px-2 text-small text-hf-primary"
          >
            via {v.label}
            <Button
              variant="ghost"
              size="sm"
              icon={X}
              aria-label={`Remove via-point ${v.label} from the leg to ${name}`}
              onClick={() => onEdit?.({ kind: "removeVia", target, index: k })}
            />
          </span>
        ))}
        <Button variant="ghost" size="sm" icon={MapPin} onClick={() => onAddVia?.(target)}>
          Add via-point
        </Button>
      </div>
    );

  return (
    <section aria-label="Stops" className="flex flex-col gap-2">
      <h2 className="text-h3 text-hf-primary">Stops</h2>
      {stops.length === 0 ? (
        <p className="text-small text-hf-muted">Pick POIs on the map or from the list.</p>
      ) : (
        <ol ref={list} className="flex flex-col gap-1">
          {stops.map((s, i) => (
            <li
              key={s.poiId}
              data-stop-index={i}
              className={`flex flex-col gap-1 rounded-md px-2 py-1 ${selected === i ? "bg-hf-accent-soft" : ""} ${over === i && dragging !== null ? "ring-2 ring-hf-focus" : ""}`}
            >
              <div className="flex items-center gap-2">
                {disabled ? null : (
                  <span
                    role="presentation"
                    className="cursor-grab touch-none text-hf-muted"
                    title={s.chainHead === true ? "Drag the chain" : "Drag to reorder"}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      setDragging(i);
                    }}
                  >
                    <GripVertical size={16} aria-hidden="true" />
                  </span>
                )}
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
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-6">
                {legControls(i, s.name, s.locked === true, s.via ?? [])}
                {s.heading === undefined || s.heading === null ? null : (
                  <span className="text-small text-hf-secondary">
                    Stop heading <span className="font-data text-data">{s.heading}°</span>
                  </span>
                )}
                {s.notPlanned === undefined || s.notPlanned === null ? null : (
                  <>
                    <span className="text-small text-hf-secondary">{s.notPlanned}</span>
                    {disabled ? null : (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={X}
                        onClick={() => onEdit?.({ kind: "removeChain", index: i })}
                      >
                        Remove chain
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      {end === null ? null : (
        <div aria-label="End" className="flex flex-col gap-1 rounded-md px-2 py-1">
          <p className="text-body text-hf-primary">End · {end.name}</p>
          <div className="pl-6">{legControls("end", end.name, end.locked, end.via)}</div>
        </div>
      )}
    </section>
  );
}
