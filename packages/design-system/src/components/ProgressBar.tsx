export interface ProgressBarProps {
  /** Steps done, such as waypoints reached. */
  value: number;
  /** Steps in all; 0 shows an empty bar. */
  max: number;
  /** What the bar measures, shown above it and used as its accessible name ("Route A · waypoint 4 of 9"). */
  label: string;
}

/** A run's progress: its text, then a 6 px bar in accent on bg-raised (ProgressBar.md). */
export function ProgressBar({ value, max, label }: ProgressBarProps) {
  const total = Math.max(0, Math.round(max));
  const done = Math.max(0, Math.min(total, Math.round(value)));
  const percent = total === 0 ? 0 : (done / total) * 100;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-small text-hf-secondary">{label}</span>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-1.5 overflow-hidden rounded-pill bg-hf-raised"
      >
        <span className="block h-full rounded-pill bg-hf-accent" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}
