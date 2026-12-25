/**
 * Event order and "events may be missing" spans (F-14b Technical Plan §4,
 * F-46's inputs to F-14b). Browser-safe.
 *
 * A current-boot event is placed at its `time`. A replay is one robot's events
 * received within `REPLAY_WINDOW_MS` of each other with rising `receivedSeq`;
 * its previous-boot events are placed just before the replay's earliest
 * current-boot time, in arrival order, or at their arrival when the replay has
 * none. A place before the period's start is clipped to it. Events are then
 * ordered by place, `receivedAt` and `receivedSeq`. A `gapBefore` row makes a
 * span back to the previous row in arrival order, clipped at the start. The
 * node of events other than waypoint reached and skipped is dropped.
 */
import { REPLAY_WINDOW_MS } from "./limits.js";
import type { EventRow, OrderedEvent, Span } from "./types.js";

const NODE_TYPES = new Set(["waypoint_reached", "waypoint_skipped"]);

const seq = (e: EventRow): bigint => BigInt(e.receivedSeq);

function byArrival(a: EventRow, b: EventRow): number {
  if (a.receivedAt !== b.receivedAt) return a.receivedAt - b.receivedAt;
  const d = seq(a) - seq(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

export function orderEvents(
  rows: readonly EventRow[],
  fromMs: number,
): { events: OrderedEvent[]; gaps: Span[] } {
  const arrival = [...rows].sort(byArrival);
  // Replays: runs in arrival order, each next row within the window and with a rising seq.
  const replays: EventRow[][] = [];
  for (const row of arrival) {
    const run = replays[replays.length - 1];
    const prev = run?.[run.length - 1];
    if (
      run !== undefined &&
      prev !== undefined &&
      row.receivedAt - prev.receivedAt <= REPLAY_WINDOW_MS &&
      seq(row) > seq(prev)
    ) {
      run.push(row);
    } else {
      replays.push([row]);
    }
  }
  const placed: OrderedEvent[] = [];
  for (const replay of replays) {
    const current = replay.filter((e) => !e.fromPreviousBoot);
    const earliest = current.length > 0 ? Math.min(...current.map((e) => e.time)) : null;
    const previous = replay.filter((e) => e.fromPreviousBoot);
    previous.forEach((e, i) => {
      // Just before the earliest current-boot event, keeping arrival order.
      const at = earliest === null ? e.receivedAt : earliest - (previous.length - i);
      placed.push({ ...e, displayTime: Math.max(at, fromMs) });
    });
    for (const e of current) placed.push({ ...e, displayTime: Math.max(e.time, fromMs) });
  }
  for (const e of placed) {
    if (!NODE_TYPES.has(e.type)) {
      e.nodeId = null;
      e.nodeName = null;
    }
  }
  placed.sort((a, b) => a.displayTime - b.displayTime || byArrival(a, b));
  const gaps: Span[] = [];
  arrival.forEach((row, i) => {
    if (!row.gapBefore) return;
    // Back to the previous row in arrival order (or the period's start when
    // that row is before the period and not read), clipped at the start.
    const prev = arrival[i - 1];
    const from = Math.max(prev?.time ?? fromMs, fromMs);
    const to = Math.max(row.time, fromMs);
    if (to > from) gaps.push({ from, to });
  });
  return { events: placed, gaps };
}
