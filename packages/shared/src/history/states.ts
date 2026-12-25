/**
 * State spans from F-45's state-change rows (F-14b Technical Plan §4,
 * decisions F14b-D6, R1, R5). Browser-safe.
 *
 * Rows are given in time order, from the robot's last row before the period
 * to its first row after it. A span runs from a row to the next row. Its kind,
 * in order of precedence:
 *   unknown     the next row is a gap row (F-45's first rule), or before the
 *               robot's first row;
 *   other_site  the row names another site or no site (no fields are kept);
 *   offline     the row says disconnected (its columns are the last state
 *               reported);
 *   state       otherwise.
 * Consecutive spans with equal kind and drawn fields are merged, so a row that
 * changes only waypoint progress never starts a span. Spans are clipped to the
 * period.
 */
import type { StateRow, StateSpan, StateSpanKind } from "./types.js";

function spanFor(
  row: StateRow,
  next: StateRow | undefined,
  siteId: string,
): Omit<StateSpan, "from" | "to"> {
  let kind: StateSpanKind;
  if (next?.gapBefore === true) kind = "unknown";
  else if (row.siteId !== siteId) kind = "other_site";
  else if (!row.connected) kind = "offline";
  else kind = "state";
  if (kind === "unknown" || kind === "other_site") return { kind };
  return {
    kind,
    activity: row.activity,
    paused: row.paused,
    ...(row.errorReason !== null || row.errorMessage !== null
      ? { error: { reason: row.errorReason, message: row.errorMessage } }
      : {}),
    runId: row.runId,
    missionName: row.missionName,
  };
}

const sameFields = (a: StateSpan, b: Omit<StateSpan, "from" | "to">): boolean =>
  a.kind === b.kind &&
  a.activity === b.activity &&
  a.paused === b.paused &&
  a.runId === b.runId &&
  a.missionName === b.missionName &&
  a.error?.reason === b.error?.reason &&
  a.error?.message === b.error?.message;

export function stateSpans(
  rows: readonly StateRow[],
  siteId: string,
  fromMs: number,
  toMs: number,
): StateSpan[] {
  const out: StateSpan[] = [];
  const push = (from: number, to: number, fields: Omit<StateSpan, "from" | "to">): void => {
    const a = Math.max(from, fromMs);
    const b = Math.min(to, toMs);
    if (b <= a) return;
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.to === a && sameFields(prev, fields)) {
      prev.to = b;
      return;
    }
    out.push({ from: a, to: b, ...fields });
  };
  const first = rows[0];
  if (first === undefined) {
    push(fromMs, toMs, { kind: "unknown" });
    return out;
  }
  // Before the robot's first row, nothing is known.
  if (first.time > fromMs) push(fromMs, first.time, { kind: "unknown" });
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    push(row.time, next?.time ?? toMs, spanFor(row, next, siteId));
  });
  return out;
}

/** True when `t` falls in a span of kind `state` or `offline`: the robot was at this site (F14b-R1). */
export function inScope(spans: readonly StateSpan[], t: number): boolean {
  const span =
    spans.find((s) => s.from <= t && t < s.to) ??
    (spans.at(-1)?.to === t ? spans.at(-1) : undefined);
  return span !== undefined && (span.kind === "state" || span.kind === "offline");
}
