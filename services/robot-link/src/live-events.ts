/**
 * What robot-link does with the live events it hears on `hf_live_robot`
 * (F-08 §7, F-14a Technical Plan §2). Moved out of `main.ts` so it can be
 * tested: a queued command wakes the robot's delivery; a certificate change or
 * a robot moved to another site reloads the robot cache (F-14a: so stored
 * positions and presence follow the robot's new site within about a second);
 * a gap in the bus reloads it too, as events may have been missed.
 */
import type { LiveEvent } from "@humanagi/shared/live";

export interface LiveEventDeps {
  cache: { reloadSoon(): void };
  commands: { wake(tenantId: string, robotId: string): unknown };
  /** F-18a: a delivery offered by api wakes the robot's offers. */
  deliveries?: { wake(tenantId: string, robotId: string): unknown };
}

export function liveEventHandler(deps: LiveEventDeps): {
  onEvent: (event: LiveEvent) => void;
  onGap: () => void;
} {
  return {
    onEvent: (event) => {
      if (event.type === "robot.certificate.changed" || event.type === "robot.moved") {
        deps.cache.reloadSoon();
      }
      // api's wake-up (F-08 §7): deliver that robot's queued commands now.
      if (event.type === "robot.command.queued" && event.robotId) {
        void deps.commands.wake(event.tenantId, event.robotId);
      }
      // F-18a: api's delivery wake-up: offer that robot's open deliveries now.
      if (event.type === "robot.delivery.queued" && event.robotId) {
        void deps.deliveries?.wake(event.tenantId, event.robotId);
      }
    },
    onGap: () => deps.cache.reloadSoon(),
  };
}
