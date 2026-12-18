import { CircleStop } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { stopAction } from "../reserved/tones";
import { Icon } from "./Icon";

/** Rule 3: part of the component; it may not be removed. */
export const STOP_HINT =
  "Sends a stop request. Not an emergency stop — use the robot's E-stop for safety.";

export interface StopButtonProps {
  /** The robot it stops, named on the button ("Stop Q-07"). */
  robotName: string;
  /** Called once when the press has been held for `holdMs`. */
  onStop: () => void;
  /** How long to hold, 600 ms by default (rule 3). */
  holdMs?: number;
  /** What the robot will do, from its declared effect ("Q-07 will hold an error until someone resets it."). */
  effectLine?: string;
  /** The latest stop request's outcome, shown under the hint. */
  outcome?: ReactNode;
}

/**
 * Sends a software stop request to one robot after a 600 ms press-and-hold,
 * by pointer or with Enter or Space held down; the hint is always shown
 * (StopButton.md, rule 3). A click or a single key press does nothing.
 */
export function StopButton({
  robotName,
  onStop,
  holdMs = 600,
  effectLine,
  outcome,
}: StopButtonProps) {
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hintId = useId();
  const howId = useId();

  const cancel = () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    setHolding(false);
  };
  const start = () => {
    if (timer.current !== undefined) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setHolding(false);
      onStop();
    }, holdMs);
  };
  // An unmounted button never fires a stop.
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-describedby={`${howId} ${hintId}`}
        className={cn(
          "relative inline-flex h-control-lg items-center justify-center gap-2 self-start overflow-hidden rounded-md px-6 text-body-strong select-none",
          stopAction.buttonClass,
        )}
        onClick={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          if (e.button === 0) start();
        }}
        onPointerUp={cancel}
        onPointerLeave={cancel}
        onPointerCancel={cancel}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          if (!e.repeat) start();
        }}
        onKeyUp={(e) => {
          if (e.key === "Enter" || e.key === " ") cancel();
        }}
        onBlur={cancel}
      >
        <span className={stopAction.iconClass}>
          <Icon icon={CircleStop} />
        </span>
        Stop {robotName}
        <span
          aria-hidden="true"
          data-holding={holding || undefined}
          className={cn("absolute bottom-0 left-0 h-1", stopAction.fillClass)}
          style={{
            width: holding ? "100%" : "0%",
            transition: holding ? `width ${holdMs}ms linear` : "none",
          }}
        />
      </button>
      <span id={howId} className="sr-only">
        Press and hold for {holdMs / 1000} seconds to send.
      </span>
      <p id={hintId} className="text-small text-hf-secondary">
        {STOP_HINT}
      </p>
      {effectLine !== undefined ? (
        <p className="text-small text-hf-secondary">{effectLine}</p>
      ) : null}
      {outcome !== undefined ? <div className="text-small">{outcome}</div> : null}
    </div>
  );
}
