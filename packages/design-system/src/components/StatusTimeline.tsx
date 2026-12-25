import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "../lib/cn";
import { statusTone, type RobotStatus } from "../reserved/tones";
import { Icon } from "./Icon";

/** A span on a lane: a state (with its status word), a stop or a gap (StatusTimeline.md). */
export interface TimelineSpan {
  id: string;
  /** Milliseconds since the epoch. */
  from: number;
  to: number;
  /** The words shown and read out, e.g. "Navigating 10:02–10:14". */
  label: string;
  /** A robot state: the chip's tint and word. Omitted for stops and gaps (neutral). */
  status?: RobotStatus;
  /** Gaps are dashed. */
  pattern?: "dashed";
}

/** A point in time: an event, a command or a re-map. */
export interface TimelineMark {
  id: string;
  at: number;
  label: string;
  icon: LucideIcon;
}

export interface TimelineLane {
  id: string;
  label: string;
  spans: TimelineSpan[];
}

export type TimelineEntry =
  { kind: "span"; span: TimelineSpan } | { kind: "mark"; mark: TimelineMark };

export interface TimelineTick {
  at: number;
  label: string;
  /** The UTC offset changes here (daylight saving); the label says how. */
  offsetChange?: boolean;
}

export interface StatusTimelineProps {
  /** What the timeline is of, e.g. "SIM-03": its accessible name. */
  label: string;
  from: number;
  to: number;
  lanes: TimelineLane[];
  marks: TimelineMark[];
  ticks: TimelineTick[];
  /** The moment the slider points at, drawn as a line. */
  moment?: number;
  onSelect: (entry: TimelineEntry) => void;
  /** Set once the lanes have drawn; sets `data-ready` (for measurements). */
  ready?: boolean;
}

const pct = (t: number, from: number, to: number): number =>
  Math.min(100, Math.max(0, ((t - from) / Math.max(1, to - from)) * 100));

/** Marks closer than one pixel draw as one, with a count (StatusTimeline.md). */
function groupMarks(marks: TimelineMark[], from: number, to: number, width: number) {
  const msPerPx = (to - from) / Math.max(1, width);
  const sorted = [...marks].sort((a, b) => a.at - b.at);
  const groups: TimelineMark[][] = [];
  for (const m of sorted) {
    const g = groups[groups.length - 1];
    const first = g?.[0];
    if (g !== undefined && first !== undefined && m.at - first.at < msPerPx) g.push(m);
    else groups.push([m]);
  }
  return groups;
}

/**
 * One robot's history on a time axis: lanes of spans (state; position) and
 * marks, each a button that moves the moment there (StatusTimeline.md, F-14b).
 */
export function StatusTimeline({
  label,
  from,
  to,
  lanes,
  marks,
  ticks,
  moment,
  onSelect,
  ready,
}: StatusTimelineProps) {
  const track = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  useEffect(() => {
    const el = track.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w !== undefined && w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const groups = useMemo(() => groupMarks(marks, from, to, width), [marks, from, to, width]);

  // Arrow keys move focus between entries in time order (roving focus).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const root = e.currentTarget;
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("button[data-entry]")].sort(
      (a, b) => Number(a.dataset["at"]) - Number(b.dataset["at"]),
    );
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = buttons[e.key === "ArrowRight" ? i + 1 : i - 1];
    if (next !== undefined) {
      e.preventDefault();
      next.focus();
    }
  };

  return (
    <div
      role="group"
      aria-label={label}
      data-ready={ready === true ? "true" : undefined}
      className="flex flex-col gap-1"
      onKeyDown={onKeyDown}
    >
      {lanes.map((lane) => (
        <div key={lane.id} className="grid grid-cols-[8rem_1fr] items-center gap-2">
          <span className="text-label uppercase text-hf-secondary">{lane.label}</span>
          <div
            ref={lane === lanes[0] ? track : undefined}
            className="relative h-6 rounded-sm bg-hf-raised"
          >
            {lane.spans.map((s) => {
              const tone = s.status !== undefined ? statusTone[s.status] : undefined;
              return (
                <button
                  key={s.id}
                  type="button"
                  data-entry="span"
                  data-at={s.from}
                  aria-label={s.label}
                  title={s.label}
                  onClick={() => onSelect({ kind: "span", span: s })}
                  className={cn(
                    "absolute inset-y-0 overflow-hidden rounded-sm px-1 text-left text-small text-hf-primary whitespace-nowrap",
                    tone !== undefined ? tone.chipClass : "border border-hf-control bg-hf-surface",
                    s.pattern === "dashed" && "border-dashed",
                  )}
                  style={{
                    left: `${pct(s.from, from, to)}%`,
                    width: `${Math.max(0.2, pct(s.to, from, to) - pct(s.from, from, to))}%`,
                  }}
                >
                  <span aria-hidden="true">{s.label}</span>
                </button>
              );
            })}
            {moment !== undefined ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 w-0.5 bg-hf-accent"
                style={{ left: `${pct(moment, from, to)}%` }}
              />
            ) : null}
          </div>
        </div>
      ))}
      <div className="grid grid-cols-[8rem_1fr] items-center gap-2">
        <span className="text-label uppercase text-hf-secondary">Events</span>
        <div className="relative h-6">
          {groups.map((g) => {
            const first = g[0];
            if (first === undefined) return null;
            const text = g.length === 1 ? first.label : `${g.length} entries from ${first.label}`;
            return (
              <button
                key={first.id}
                type="button"
                data-entry="mark"
                data-at={first.at}
                aria-label={text}
                title={text}
                onClick={() => onSelect({ kind: "mark", mark: first })}
                className="absolute top-0 flex h-6 -translate-x-1/2 items-center gap-1 rounded-sm px-1 text-small text-hf-secondary hover:bg-hf-raised"
                style={{ left: `${pct(first.at, from, to)}%` }}
              >
                <Icon icon={first.icon} />
                {g.length > 1 ? <span aria-hidden="true">{g.length}</span> : null}
              </button>
            );
          })}
        </div>
      </div>
      <div className="grid grid-cols-[8rem_1fr] gap-2" aria-hidden="true">
        <span />
        <div className="relative h-5">
          {ticks.map((t) => (
            <span
              key={t.at}
              className={cn(
                "absolute -translate-x-1/2 font-data text-data whitespace-nowrap",
                t.offsetChange === true ? "text-hf-primary" : "text-hf-muted",
              )}
              style={{ left: `${pct(t.at, from, to)}%` }}
            >
              {t.label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
