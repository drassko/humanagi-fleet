import { useEffect, useState, type KeyboardEvent } from "react";
import { cn } from "../lib/cn";
import { fieldError } from "../reserved/tones";

export interface TimeSliderProps {
  /** Accessible name, e.g. "Moment". */
  label: string;
  /** Milliseconds since the epoch. */
  from: number;
  to: number;
  value: number;
  /** While dragging or stepping. */
  onValueChange: (ms: number) => void;
  /** On pointer up or key up: the moment is settled. */
  onValueCommit: (ms: number) => void;
  /** Arrow-key step in milliseconds. */
  step: number;
  formatTime: (ms: number) => string;
  /** A typed time ("10:42") to milliseconds, or null when not valid in the period. */
  parseTime: (text: string) => number | null;
}

const MINUTE_MS = 60_000;

/**
 * A moment inside a period (TimeSlider.md, F-14b): a native range input, so
 * pointer, touch, arrow keys, Home and End work as everywhere; Page Up/Down
 * move one minute; a text field takes a typed time.
 */
export function TimeSlider({
  label,
  from,
  to,
  value,
  onValueChange,
  onValueCommit,
  step,
  formatTime,
  parseTime,
}: TimeSliderProps) {
  const [typed, setTyped] = useState(formatTime(value));
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setTyped(formatTime(value));
    setInvalid(false);
  }, [value, formatTime]);
  const clamp = (ms: number) => Math.min(to, Math.max(from, ms));

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      onValueChange(clamp(value + (e.key === "PageUp" ? MINUTE_MS : -MINUTE_MS)));
    }
  };
  const commitTyped = () => {
    const ms = parseTime(typed);
    if (ms === null) {
      setInvalid(true);
      return;
    }
    const v = clamp(ms);
    onValueChange(v);
    onValueCommit(v);
  };

  return (
    <div className="flex items-center gap-3">
      <input
        type="range"
        aria-label={label}
        aria-valuetext={formatTime(value)}
        min={from}
        max={to}
        step={step}
        value={value}
        onChange={(e) => onValueChange(Number(e.currentTarget.value))}
        onKeyDown={onKeyDown}
        onPointerUp={(e) => onValueCommit(Number(e.currentTarget.value))}
        onKeyUp={(e) => onValueCommit(Number(e.currentTarget.value))}
        className="h-control-sm min-w-48 flex-1"
        style={{ accentColor: "var(--accent)" }}
      />
      <label className="flex items-center gap-2 text-small text-hf-secondary">
        Go to
        <input
          type="text"
          inputMode="numeric"
          value={typed}
          aria-invalid={invalid}
          onChange={(e) => setTyped(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitTyped();
          }}
          onBlur={commitTyped}
          className={cn(
            "h-control-sm w-20 rounded-md border bg-hf-raised px-2 font-data text-data text-hf-primary",
            invalid ? fieldError.borderClass : "border-hf-control",
          )}
        />
      </label>
    </div>
  );
}
