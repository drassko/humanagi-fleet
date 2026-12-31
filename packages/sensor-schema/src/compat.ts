/**
 * Version compatibility and import planning (F-11, Technical Plan §2.4).
 *
 * `compareVersions` decides what an incoming descriptor is relative to the
 * stored versions of its ID. A minor version may only widen bounds, add
 * optional parameters with defaults, add outputs, actions, analysers or
 * robot models, change `source`, `durationS`, `controlUnit`, `viewer` or
 * `format` (each at its own place in the descriptor, never a parameter that
 * happens to share the name), and change a value under an `unconfirmed`
 * pointer (removing the pointer confirms it). Nothing under an unconfirmed
 * pointer may be removed. A minor may not add a `scope: poi` action to a sensor
 * type that already has one: a second POI action needs a new major (F-15d,
 * F15d-D10), so a slot's default action never changes under a stored POI. A
 * release that adds a schema field extends this list in the same change.
 */
import { descriptorSha256 } from "./hash.js";
import type { CompatResult, Descriptor, ImportRefusal, Origin, StoredDescriptor } from "./types.js";
import { majorMinor } from "./types.js";
import { covered, escape } from "./validate.js";

/** Operator descriptor IDs start with this; release IDs never do (§2.4). */
export const LOCAL_PREFIX = "local.";

export interface Comparison {
  result: CompatResult;
  reasons: string[];
}

export function compareVersions(
  stored: readonly StoredDescriptor[],
  incoming: Descriptor,
  incomingSha256: string,
): Comparison {
  const { major, minor } = majorMinor(incoming.version);
  const same = stored.filter((s) => s.id === incoming.id);
  if (same.length === 0) return { result: "new-id", reasons: [] };
  const exact = same.find((s) => s.version === incoming.version);
  if (exact !== undefined) {
    return exact.sha256 === incomingSha256
      ? { result: "same", reasons: [] }
      : { result: "conflict", reasons: [`${incoming.version} is stored with other content`] };
  }
  const ofMajor = same.filter((s) => s.major === major);
  if (ofMajor.length === 0) return { result: "new-major", reasons: [] };
  const highest = ofMajor.reduce((a, b) => (b.minor > a.minor ? b : a));
  if (highest.minor > minor) {
    return {
      result: "out-of-order",
      reasons: [`${highest.version} is stored; ${incoming.version} is older`],
    };
  }
  const reasons = minorViolations(highest.body, incoming);
  return reasons.length === 0
    ? { result: "minor-ok", reasons: [] }
    : { result: "needs-major", reasons };
}

export interface ImportPlan {
  store: { descriptor: Descriptor; sha256: string }[];
  unchanged: Descriptor[];
  refused: { id: string; version: string; code: ImportRefusal; reasons: string[] }[];
}

/**
 * Plans one import (§2.4): sensor types before sensor platform types, each
 * compared with the stored catalogue plus what this batch stores before it.
 * The caller stores nothing when `refused` is not empty (all-or-nothing).
 */
export async function planImport(
  stored: readonly StoredDescriptor[],
  batch: readonly Descriptor[],
  origin: Origin,
): Promise<ImportPlan> {
  const plan: ImportPlan = { store: [], unchanged: [], refused: [] };
  const known: StoredDescriptor[] = [...stored];
  // A batch holds at most one file per ID (§2.4): every file of a repeated ID is refused.
  const count = new Map<string, number>();
  for (const d of batch) count.set(d.id, (count.get(d.id) ?? 0) + 1);
  const ordered = [...batch].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.id.localeCompare(b.id) ||
      majorMinor(a.version).major - majorMinor(b.version).major ||
      majorMinor(a.version).minor - majorMinor(b.version).minor,
  );
  for (const d of ordered) {
    const refuse = (code: ImportRefusal, reasons: string[]) =>
      plan.refused.push({ id: d.id, version: d.version, code, reasons });
    if ((count.get(d.id) ?? 0) > 1) {
      refuse("descriptor-invalid", [
        `the batch holds ${String(count.get(d.id))} files for ${d.id}`,
      ]);
      continue;
    }
    const local = d.id.startsWith(LOCAL_PREFIX);
    if (origin === "operator" && !local) {
      refuse("descriptor-id-not-local", [`operator IDs start with "${LOCAL_PREFIX}"`]);
      continue;
    }
    if (origin === "release" && local) {
      refuse("descriptor-id-not-local", [`release IDs never start with "${LOCAL_PREFIX}"`]);
      continue;
    }
    if (d.kind === "SensorPlatformType") {
      const missing = d.slots
        .filter(
          (s) => !known.some((k) => k.id === s.sensorType.id && k.major === s.sensorType.major),
        )
        .map((s) => `${s.slot}: ${s.sensorType.id}@${s.sensorType.major}`);
      if (missing.length > 0) {
        refuse("unknown-type", missing);
        continue;
      }
    }
    const sha256 = await descriptorSha256(d);
    const { result, reasons } = compareVersions(known, d, sha256);
    switch (result) {
      case "same":
        plan.unchanged.push(d);
        break;
      case "conflict":
        refuse("descriptor-conflict", reasons);
        break;
      case "out-of-order":
        refuse("descriptor-out-of-order", reasons);
        break;
      case "needs-major":
        refuse("descriptor-needs-major", reasons);
        break;
      default: {
        plan.store.push({ descriptor: d, sha256 });
        const { major, minor } = majorMinor(d.version);
        known.push({ id: d.id, version: d.version, major, minor, sha256, origin, body: d });
      }
    }
  }
  return plan;
}

function rank(d: Descriptor): number {
  return d.kind === "SensorType" ? 0 : 1;
}

// --- the minor-version rule ---------------------------------------------------

type Json = unknown;

interface Change {
  kind: "added" | "removed" | "changed";
  /** Pointer into the old version (for the unconfirmed rule). */
  oldPath: string;
  /** Pointer into the new version (for messages). */
  newPath: string;
  /** Names along the path, without indices, for the rules. */
  names: string[];
  before?: Json;
  after?: Json;
}

/** Arrays matched element by element on a key, so reordering is not a change. */
const KEYED: Record<string, string> = {
  actions: "id",
  outputs: "id",
  actuators: "id",
  slots: "slot",
};
/** Arrays compared as sets of strings. */
const SETS = new Set(["values", "robotModels", "analysers"]);
/**
 * Fields a minor version may change freely, by their place: the names along the
 * path (keyed arrays add no index), so a parameter called `format` is not one.
 */
const FREE: readonly (readonly string[])[] = [
  ["version"],
  ["source"],
  ["controlUnit"],
  ["actions", "durationS"],
  ["outputs", "viewer"],
  ["outputs", "format"],
];

function isFree(names: readonly string[]): boolean {
  return FREE.some((place) => place.every((n, i) => names[i] === n));
}

function minorViolations(before: Descriptor, after: Descriptor): string[] {
  const reasons: string[] = [];
  const oldUnconfirmed = new Set(before.unconfirmed);
  for (const pointer of after.unconfirmed) {
    if (oldUnconfirmed.has(pointer) || covered(before.unconfirmed, pointer)) continue;
    // F-12 (RD9): an element this version adds can't have been confirmed before.
    if (addedBy(before, after, pointer)) continue;
    reasons.push(`${pointer} becomes unconfirmed`);
  }
  const changes: Change[] = [];
  diff(before, after, "", "", [], changes);
  for (const c of changes) {
    if (secondPoiAction(c, before)) {
      reasons.push(`${c.newPath}: a second POI action needs a new major`);
    } else if (!allowedInMinor(c, before)) {
      reasons.push(describe(c));
    }
  }
  return reasons;
}

/**
 * Whether `pointer` (into `after`) addresses an element, or lies under one, that
 * `before` doesn't have. Keyed arrays are matched on their key, not their index,
 * so reordering existing elements never counts as adding one.
 */
function addedBy(before: Descriptor, after: Descriptor, pointer: string): boolean {
  let old: unknown = before;
  let neu: unknown = after;
  let parent = "";
  for (const raw of pointer.split("/").slice(1)) {
    const segment = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(neu)) {
      const element: unknown = neu[Number(segment)];
      if (element === undefined || !Array.isArray(old)) return false;
      const key = KEYED[parent];
      if (key === undefined) return false;
      const id = (element as Record<string, unknown>)[key];
      const match = (old as Record<string, unknown>[]).find((e) => e[key] === id);
      if (match === undefined) return true;
      old = match;
      neu = element;
      continue;
    }
    if (neu === null || typeof neu !== "object" || !(segment in neu)) return false;
    if (old === null || typeof old !== "object" || !(segment in old)) return true;
    old = (old as Record<string, unknown>)[segment];
    neu = (neu as Record<string, unknown>)[segment];
    parent = segment;
  }
  return false;
}

/** A new `scope: poi` action on a sensor type that already has one (F15d-D10). */
function secondPoiAction(c: Change, before: Descriptor): boolean {
  if (c.kind !== "added" || c.names.length !== 1 || c.names[0] !== "actions") return false;
  if (!isObject(c.after) || c.after.scope !== "poi") return false;
  const existing = (before as { actions?: readonly { scope?: string }[] }).actions ?? [];
  return existing.some((a) => a.scope === "poi");
}

function allowedInMinor(c: Change, before: Descriptor): boolean {
  const names = c.names;
  if (names[0] === "unconfirmed") return true; // checked separately
  if (isFree(names)) return true;
  // A value under an unconfirmed pointer may change; it may not disappear.
  if (c.kind === "changed" && covered(before.unconfirmed, c.oldPath)) return true;
  const last = names.at(-1);
  const parent = names.at(-2);
  if (c.kind === "added") {
    if (last === "actions" || last === "outputs") return true; // a new element
    if (last !== undefined && SETS.has(last) && last !== "values") return true;
    if (last === "values") return true; // a new enum value widens
    if (parent === "params") {
      // a new parameter must be optional, with a default
      return c.after !== null && typeof c.after === "object" && "default" in c.after;
    }
  }
  if (parent === "params" || names.at(-3) === "params") {
    const field = last;
    if (
      c.kind === "removed" &&
      (field === "min" || field === "max" || field?.startsWith("exclusive"))
    ) {
      return true; // dropping a bound widens
    }
    if (c.kind === "changed" && typeof c.before === "number" && typeof c.after === "number") {
      if (field === "min" || field === "exclusiveMin") return c.after <= c.before;
      if (field === "max" || field === "exclusiveMax") return c.after >= c.before;
    }
  }
  return false;
}

function describe(c: Change): string {
  const at = c.kind === "removed" ? c.oldPath : c.newPath;
  if (c.kind === "changed") {
    return `${at} changes from ${JSON.stringify(c.before)} to ${JSON.stringify(c.after)}`;
  }
  return `${at} is ${c.kind}`;
}

function isObject(v: Json): v is Record<string, Json> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function diff(
  a: Json,
  b: Json,
  oldPath: string,
  newPath: string,
  names: string[],
  out: Change[],
): void {
  const name = names.at(-1);
  if (Array.isArray(a) && Array.isArray(b)) {
    const key = name === undefined ? undefined : KEYED[name];
    if (key !== undefined) {
      const keyOf = (e: Json) => (isObject(e) ? String(e[key]) : JSON.stringify(e));
      b.forEach((eb, ib) => {
        const ia = a.findIndex((ea) => keyOf(ea) === keyOf(eb));
        if (ia === -1) {
          out.push({ kind: "added", oldPath, newPath: `${newPath}/${ib}`, names, after: eb });
        } else {
          diff(a[ia], eb, `${oldPath}/${ia}`, `${newPath}/${ib}`, names, out);
        }
      });
      a.forEach((ea, ia) => {
        if (!b.some((eb) => keyOf(eb) === keyOf(ea))) {
          out.push({ kind: "removed", oldPath: `${oldPath}/${ia}`, newPath, names, before: ea });
        }
      });
      return;
    }
    if (name !== undefined && SETS.has(name)) {
      const sa = new Set(a.map((e) => JSON.stringify(e)));
      const sb = new Set(b.map((e) => JSON.stringify(e)));
      for (const e of sb)
        if (!sa.has(e)) out.push({ kind: "added", oldPath, newPath, names, after: JSON.parse(e) });
      for (const e of sa)
        if (!sb.has(e))
          out.push({ kind: "removed", oldPath, newPath, names, before: JSON.parse(e) });
      return;
    }
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push({ kind: "changed", oldPath, newPath, names, before: a, after: b });
    }
    return;
  }
  if (isObject(a) && isObject(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const op = `${oldPath}/${escape(k)}`;
      const np = `${newPath}/${escape(k)}`;
      const childNames = [...names, k];
      if (!(k in a))
        out.push({ kind: "added", oldPath: op, newPath: np, names: childNames, after: b[k] });
      else if (!(k in b))
        out.push({ kind: "removed", oldPath: op, newPath: np, names: childNames, before: a[k] });
      else diff(a[k], b[k], op, np, childNames, out);
    }
    return;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    out.push({ kind: "changed", oldPath, newPath, names, before: a, after: b });
  }
}
