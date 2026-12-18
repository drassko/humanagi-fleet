import { cn } from "../lib/cn";
import { kpiBadDelta } from "../reserved/tones";

export interface KpiTileProps {
  /** The question it answers, as a label ("Robots working"). */
  label: string;
  /** The headline number; null shows the empty state. */
  value: number | string | null;
  /** After the value, in text-muted ("/ 9", "°C"). */
  unit?: string;
  /** One line of context ("2 charging · 1 offline"). */
  delta?: string;
  /** bad: the delta is bad for the user and reads in sev-alarm. */
  deltaTone?: "neutral" | "bad";
  /** The empty state's text, shown when value is null ("No alarm data yet."). */
  emptyText?: string;
}

/** A single headline number with its label and one line of context (KpiTile.md). */
export function KpiTile({
  label,
  value,
  unit,
  delta,
  deltaTone = "neutral",
  emptyText,
}: KpiTileProps) {
  const empty = value === null;
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-hf-subtle bg-hf-surface p-4">
      <span className="text-label text-hf-secondary">{label}</span>
      <span className="font-data text-data-xl tabular-nums">
        {empty ? <span className="text-hf-muted">—</span> : value}
        {!empty && unit !== undefined ? (
          <span className="ms-1 text-body text-hf-muted">{unit}</span>
        ) : null}
      </span>
      {empty ? (
        emptyText !== undefined ? (
          <span className="text-small text-hf-secondary">{emptyText}</span>
        ) : null
      ) : delta !== undefined ? (
        <span className={cn("text-small", deltaTone === "bad" ? kpiBadDelta : "text-hf-secondary")}>
          {delta}
        </span>
      ) : null}
    </div>
  );
}
