/**
 * Who needs someone (F-10, Goal 1): Error, Offline, or a robot showing the
 * "send a new stop" prompt. Open alarms join with F-22. The grid shows Error
 * and the stop prompt first, then Offline, then everyone else, each by name.
 */
import type { RobotStatus } from "@humanagi/design-system";

export interface AttentionInput {
  name: string;
  status: RobotStatus;
  stopPrompt: boolean;
}

export function needsAttention(r: AttentionInput): boolean {
  return r.status === "error" || r.status === "offline" || r.stopPrompt;
}

function rank(r: AttentionInput): number {
  if (r.status === "error" || r.stopPrompt) return 0;
  if (r.status === "offline") return 1;
  return 2;
}

const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The grid's order: rank, then name (Q-2 before Q-10). */
export function attentionOrder<T extends AttentionInput>(robots: readonly T[]): T[] {
  return [...robots].sort((a, b) => rank(a) - rank(b) || byName.compare(a.name, b.name));
}
