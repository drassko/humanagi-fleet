/**
 * Compare a draft with a published version (F-17b TP §10, F17b-D9): stops added,
 * removed and moved; distance for both; time by the version's validity; and the
 * legs that differ, matched by their (from, to) stop pair and compared on nodes
 * and anchors. "Moved" uses the longest common subsequence of the stops both
 * contain, so adding one stop at the front moves nothing. After a re-map only the
 * stop changes and the two distances are compared.
 */
import type { RouteValidity, StoredLeg } from "@humanagi/shared/routes";

export interface CompareSide {
  stops: { poiId: string; via?: number[] }[];
  endVia: number[];
  legs: readonly StoredLeg[];
}

export interface LegDiff {
  /** The leg's pair, as "start" / a POI id → a POI id / "end". */
  from: string;
  to: string;
  kind: "changed" | "via_only";
}

export interface Comparison {
  added: string[];
  removed: string[];
  moved: string[];
  lengthM: { draft: number; version: number };
  /** The draft's time; the version's on the current map version, or why it is unavailable. */
  timeS: { draft: number; version: number | null; unavailable: string | null };
  legs: LegDiff[];
  mapReplaced: boolean;
}

/** The longest common subsequence of two lists of ids. */
export function lcs(a: readonly string[], b: readonly string[]): string[] {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      const row = dp[i] as number[];
      row[j] =
        a[i] === b[j]
          ? ((dp[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((dp[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push(a[i] as string);
      i += 1;
      j += 1;
    } else if (((dp[i + 1] as number[])[j] as number) >= ((dp[i] as number[])[j + 1] as number)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return out;
}

function pairs(side: CompareSide): Map<string, { leg: StoredLeg | undefined; via: number[] }> {
  const ids = ["start", ...side.stops.map((s) => s.poiId), "end"];
  const out = new Map<string, { leg: StoredLeg | undefined; via: number[] }>();
  for (let k = 0; k + 1 < ids.length; k += 1) {
    const via = k < side.stops.length ? (side.stops[k]?.via ?? []) : side.endVia;
    out.set(`${ids[k]}>${ids[k + 1]}`, { leg: side.legs[k], via });
  }
  return out;
}

const sum = (legs: readonly StoredLeg[], f: (l: StoredLeg) => number) =>
  legs.reduce((s, l) => s + f(l), 0);

export function compareRoutes(
  draft: CompareSide,
  version: CompareSide,
  validity: RouteValidity | null,
): Comparison {
  const d = draft.stops.map((s) => s.poiId);
  const v = version.stops.map((s) => s.poiId);
  const inV = new Set(v);
  const inD = new Set(d);
  const sharedD = d.filter((id) => inV.has(id));
  const sharedV = v.filter((id) => inD.has(id));
  const kept = new Set(lcs(sharedD, sharedV));
  const mapReplaced = validity?.state === "map_replaced";
  const legs: LegDiff[] = [];
  if (!mapReplaced) {
    const before = pairs(version);
    for (const [key, now] of pairs(draft)) {
      const was = before.get(key);
      if (was === undefined || now.leg === undefined || was.leg === undefined) continue;
      const [from, to] = key.split(">") as [string, string];
      const samePath =
        now.leg.nodes.join() === was.leg.nodes.join() &&
        now.leg.anchors.join() === was.leg.anchors.join();
      if (!samePath) legs.push({ from, to, kind: "changed" });
      else if (now.via.join() !== was.via.join()) legs.push({ from, to, kind: "via_only" });
    }
  }
  const state = validity?.state ?? null;
  const unavailable =
    mapReplaced || state === null
      ? null
      : state === "valid"
        ? null
        : state === "needs_replan"
          ? "needs re-plan"
          : "unavailable";
  return {
    added: d.filter((id) => !inV.has(id)),
    removed: v.filter((id) => !inD.has(id)),
    moved: sharedD.filter((id) => !kept.has(id)),
    lengthM: {
      draft: sum(draft.legs, (l) => l.lengthM),
      version: sum(version.legs, (l) => l.lengthM),
    },
    timeS: {
      draft: sum(draft.legs, (l) => l.timeS),
      version: state === "valid" ? (validity?.timeS ?? null) : null,
      unavailable,
    },
    legs,
    mapReplaced,
  };
}
