/**
 * The via-point rules (F-17b TP §3, F17b-D5), in one place: the plan request
 * check, findings and publish, the leg endpoint and the console all call
 * `viaProblems`. The worker needs no copy, because `api` checks every request
 * before enqueueing it.
 */
import { MAX_VIA } from "./schema.js";

export type ViaRule = "not_in_version" | "equals_end" | "repeated" | "too_many";

export interface ViaProblem {
  rule: ViaRule;
  /** The index in `via` of the first via-point that breaks the rule. */
  index: number;
}

/**
 * The first broken rule of a leg's via-points, or `null`. `has` says whether a
 * node is in the map version. `from` and `to` are the leg's ends; `null` skips
 * the "equals an end" rule for that end (a start the worker defaults).
 */
export function viaProblems(
  has: (id: number) => boolean,
  from: number | null,
  via: readonly number[],
  to: number | null,
): ViaProblem | null {
  if (via.length > MAX_VIA) return { rule: "too_many", index: MAX_VIA };
  for (let i = 0; i < via.length; i += 1) {
    const v = via[i] as number;
    if (!has(v)) return { rule: "not_in_version", index: i };
    if (v === from || v === to) return { rule: "equals_end", index: i };
    if (i > 0 && via[i - 1] === v) return { rule: "repeated", index: i };
  }
  return null;
}

/** A one-line message for a broken rule, used by problem details and findings. */
export function viaProblemMessage(p: ViaProblem, via: readonly number[]): string {
  const node = via[p.index];
  switch (p.rule) {
    case "too_many":
      return `A leg can have at most ${MAX_VIA} via-points.`;
    case "not_in_version":
      return `Via-point node ${node} is not in this map version.`;
    case "equals_end":
      return `Via-point node ${node} is an end of its own leg.`;
    case "repeated":
      return `Via-point node ${node} repeats the via-point before it.`;
  }
}
