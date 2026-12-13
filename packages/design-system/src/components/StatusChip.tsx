import {
  BatteryCharging,
  CirclePause,
  Footprints,
  Navigation,
  OctagonAlert,
  Pause,
  ScanSearch,
  WifiOff,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../lib/cn";
import { relativeTime } from "../lib/relative-time";
import { statusTone, type RobotStatus } from "../reserved/tones";
import { Icon } from "./Icon";

export type { RobotStatus };

export interface StatusChipProps {
  status: RobotStatus;
  /** Offline only: the time of the robot's last message, shown as "Offline · 4 min ago". */
  lastSeen?: Date;
}

// CLAUDE.md §20.4: each state's icon and word are fixed.
const STATUS: Record<RobotStatus, { icon: LucideIcon; word: string }> = {
  idle: { icon: CirclePause, word: "Idle" },
  charging: { icon: BatteryCharging, word: "Charging" },
  inspecting: { icon: ScanSearch, word: "Inspecting" },
  guiding: { icon: Footprints, word: "Guiding" },
  navigating: { icon: Navigation, word: "Navigating" },
  paused: { icon: Pause, word: "Paused" },
  error: { icon: OctagonAlert, word: "Error" },
  offline: { icon: WifiOff, word: "Offline" },
  maintenance: { icon: Wrench, word: "Maintenance" },
};

/** A robot's state: colour, icon and word together (StatusChip.md). Never for alarms. */
export function StatusChip({ status, lastSeen }: StatusChipProps) {
  const { icon, word } = STATUS[status];
  const tone = statusTone[status];
  const offline = status === "offline";
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1 rounded-sm px-2 text-small font-medium whitespace-nowrap",
        tone.chipClass,
        offline ? "text-hf-secondary" : "text-hf-primary",
      )}
    >
      <span className={tone.iconClass}>
        <Icon icon={icon} />
      </span>
      {offline && lastSeen !== undefined ? `${word} · ${relativeTime(lastSeen)}` : word}
    </span>
  );
}
