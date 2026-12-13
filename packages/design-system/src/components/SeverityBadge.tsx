import { cn } from "../lib/cn";
import { severityTone, type Severity } from "../reserved/tones";

export type { Severity };

export interface SeverityBadgeProps {
  severity: Severity;
}

const WORD: Record<Severity, string> = {
  critical: "Critical",
  alarm: "Alarm",
  warning: "Warning",
  info: "Info",
  ok: "OK",
};

/** An alarm or result severity, always next to the value or title it qualifies (SeverityBadge.md). */
export function SeverityBadge({ severity }: SeverityBadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center rounded-sm px-2 text-label whitespace-nowrap",
        severityTone[severity],
      )}
    >
      {WORD[severity]}
    </span>
  );
}
