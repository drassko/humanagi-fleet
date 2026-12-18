import { WifiOff } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { batteryLevel } from "../reserved/tones";
import { Icon } from "./Icon";

export interface TelemetryProps {
  /** 0–100; null when the robot has not reported it (shown as unknown). */
  batteryPercent: number | null;
  /** The battery is charging; said in the battery's accessible name. */
  charging?: boolean;
  /** 0–100; null when unknown. Leave undefined to hide the signal. */
  signalPercent?: number | null;
  /** The robot is offline: the signal shows zero bars and the wifi-off icon. */
  offline?: boolean;
  /** Text after the indicators, such as "Updated 5 s ago". */
  children?: ReactNode;
}

/** The battery's level band (Telemetry.md): above 30 %, 15–30 %, below 15 %. */
export function batteryBand(percent: number): keyof typeof batteryLevel {
  if (percent < 15) return "critical";
  if (percent <= 30) return "low";
  return "ok";
}

/** Lit bars out of four: none at 0 %, at least one above it. */
export function signalBars(percent: number): number {
  if (percent <= 0) return 0;
  return Math.max(1, Math.min(4, Math.round(percent / 25)));
}

// The four bars' heights: 4, 8, 10 and 14 px.
const BAR_HEIGHT = ["h-1", "h-2", "h-2.5", "h-3.5"] as const;

function Battery({ percent, charging }: { percent: number | null; charging: boolean }) {
  const known = percent !== null;
  const value = known ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
  const band = known ? batteryBand(value) : undefined;
  const name = known ? `Battery ${value} %${charging ? ", charging" : ""}` : "Battery unknown";
  return (
    <span className="inline-flex items-center gap-2" role="img" aria-label={name}>
      <span className="inline-block h-2 w-10 overflow-hidden rounded-pill bg-hf-raised ring-1 ring-hf-subtle ring-inset">
        {band !== undefined ? (
          <span
            className={cn("block h-full rounded-pill", batteryLevel[band])}
            style={{ width: `${value}%` }}
            data-level={band}
          />
        ) : null}
      </span>
      <span className="font-data text-data tabular-nums" aria-hidden="true">
        {known ? `${value}%` : "—"}
      </span>
    </span>
  );
}

function Signal({ percent, offline }: { percent: number | null; offline: boolean }) {
  const lit = offline || percent === null ? 0 : signalBars(percent);
  const name = offline
    ? "Signal: offline"
    : percent === null
      ? "Signal unknown"
      : `Signal ${lit} of 4`;
  return (
    <span className="inline-flex items-center gap-1" role="img" aria-label={name}>
      <span className="inline-flex h-3.5 items-end gap-px text-hf-secondary">
        {BAR_HEIGHT.map((height, i) => (
          <span
            key={height}
            className={cn(
              "block w-0.75 rounded-sm",
              height,
              i < lit ? "bg-current" : "bg-hf-subtle",
            )}
          />
        ))}
      </span>
      {offline ? (
        <span className="text-hf-secondary">
          <Icon icon={WifiOff} />
        </span>
      ) : null}
    </span>
  );
}

/** Battery and signal for robot cards, table rows and the map tooltip (Telemetry.md). */
export function Telemetry({
  batteryPercent,
  charging = false,
  signalPercent,
  offline = false,
  children,
}: TelemetryProps) {
  return (
    <div className="flex flex-wrap items-center gap-4 text-small text-hf-secondary">
      <Battery percent={batteryPercent} charging={charging} />
      {signalPercent !== undefined || offline ? (
        <Signal percent={signalPercent ?? null} offline={offline} />
      ) : null}
      {children !== undefined ? <span>{children}</span> : null}
    </div>
  );
}
