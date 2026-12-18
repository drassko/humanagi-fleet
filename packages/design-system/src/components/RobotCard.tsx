import { OctagonAlert, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import { robotAlert } from "../reserved/tones";
import { Icon } from "./Icon";
import { ProgressBar } from "./ProgressBar";
import { robotModelImage } from "../assets/robots";
import { RobotSilhouette } from "./RobotSilhouette";
import { StatusChip, type RobotStatus } from "./StatusChip";
import { Telemetry } from "./Telemetry";

export interface RobotCardAlert {
  /** error: a latched error (sev-critical); warning: a prompt such as "send a new stop" (sev-warning). */
  tone: "error" | "warning";
  text: string;
  /** Further open items, shown as "+2 more". */
  more?: number;
}

export interface RobotCardProps {
  /** The robot dashboard; the whole card is this one link. */
  href: string;
  name: string;
  /** The model code in the media panel's top-right ("A2-W"). */
  modelCode: string;
  /** Under the name: model, role and sensor kit ("Unitree A2-W · Inspection"). */
  subtitle: string;
  status: RobotStatus;
  /** Offline only: the robot's last message, for the chip. */
  lastSeen?: Date;
  /** What the robot is doing ("Route A · waypoint 4 of 9", "Ready · no mission"). */
  task: string;
  /** A run's progress, shown as a bar under the task. */
  progress?: { reached: number; total: number };
  batteryPercent: number | null;
  charging?: boolean;
  signalPercent?: number | null;
  /** After the telemetry ("Updated 5 s ago"). */
  updated?: string;
  /** At most one alert line: the most severe open item. */
  alert?: RobotCardAlert;
  /** A 2 px accent ring. */
  selected?: boolean;
  /** Renders the link; the console passes its router's Link. A plain <a> by default. */
  renderLink?: (props: { href: string; className: string; children: ReactNode }) => ReactNode;
}

const plainLink: NonNullable<RobotCardProps["renderLink"]> = ({ children, ...props }) => (
  <a {...props}>{children}</a>
);

/** One robot in the fleet grid: what it is, what it is doing, whether it needs someone (RobotCard.md). */
export function RobotCard({
  href,
  name,
  modelCode,
  subtitle,
  status,
  lastSeen,
  task,
  progress,
  batteryPercent,
  charging,
  signalPercent,
  updated,
  alert,
  selected = false,
  renderLink = plainLink,
}: RobotCardProps) {
  const offline = status === "offline";
  const image = robotModelImage(modelCode);
  const body = (
    <>
      {/* Full-bleed to the card's edges, as the design system's media panel (200 px, image ≤ 148 px). */}
      <div className="relative -mx-4 -mt-4 flex h-50 items-end justify-center overflow-hidden rounded-t-lg border-b border-hf-subtle bg-hf-raised pt-12 text-hf-muted">
        {/* The model's image (decorative: the card names the model), or the neutral silhouette. */}
        <span
          className={cn(
            "mb-2 flex h-full max-h-37 max-w-3/4 items-end justify-center",
            offline && "opacity-50 grayscale",
          )}
        >
          {image !== undefined ? (
            <img
              src={image.src}
              alt=""
              className="h-full w-auto object-contain object-bottom"
              draggable={false}
            />
          ) : (
            <RobotSilhouette />
          )}
        </span>
        <span className="absolute top-3 left-3">
          <StatusChip status={status} {...(lastSeen !== undefined ? { lastSeen } : {})} />
        </span>
        <span className="absolute top-3 right-3 font-data text-data text-hf-secondary">
          {modelCode}
        </span>
      </div>
      <div className="flex flex-col">
        <span className="text-h3">{name}</span>
        <span className="text-small text-hf-muted">{subtitle}</span>
      </div>
      {progress !== undefined ? (
        <ProgressBar value={progress.reached} max={progress.total} label={task} />
      ) : (
        <span className="text-small text-hf-secondary">{task}</span>
      )}
      <Telemetry
        batteryPercent={batteryPercent}
        {...(charging !== undefined ? { charging } : {})}
        {...(signalPercent !== undefined ? { signalPercent } : {})}
        offline={offline}
      >
        {updated}
      </Telemetry>
      {alert !== undefined ? (
        <span
          className={cn(
            "flex items-center gap-2 rounded-md p-2 text-small",
            robotAlert[alert.tone].lineClass,
          )}
        >
          <span className={robotAlert[alert.tone].iconClass}>
            <Icon icon={alert.tone === "error" ? OctagonAlert : TriangleAlert} />
          </span>
          <span className="min-w-0 flex-1">{alert.text}</span>
          {alert.more !== undefined && alert.more > 0 ? (
            <span className="text-hf-secondary">+{alert.more} more</span>
          ) : null}
        </span>
      ) : null}
    </>
  );
  return renderLink({
    href,
    className: cn(
      "flex flex-col gap-3 rounded-lg border bg-hf-surface p-4 text-hf-primary no-underline hover:border-hf-control",
      selected ? "border-transparent ring-2 ring-hf-accent" : "border-hf-subtle",
    ),
    children: body,
  });
}
