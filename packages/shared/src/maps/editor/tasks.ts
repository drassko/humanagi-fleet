/**
 * POI capture settings (F-15d design TP §2–§7): the checks, the entries a
 * publish stores, and the edits. Browser-safe. Every capturing slot has an
 * implicit default task, its sensor type's single POI action with the
 * descriptor's defaults (F15d-D10); the draft keeps only changed values.
 * Imports only types from `poi.ts`, which imports values from here.
 */
import { clampValue, inBounds, typeOk } from "../../sensors/params.js";
import type { DocPoi, MapDocument, TaskValue, VersionTask } from "./document.js";
import { EditRefused } from "./edit.js";
import type { ParamView, SensorPlatformTypeView, SlotView } from "./poi.js";
import type { Finding } from "./validate.js";

/** The slots any aim step names, in first-use order. */
export function capturingSlots(poi: Pick<DocPoi, "aim">): string[] {
  const out: string[] = [];
  for (const step of poi.aim)
    for (const slot of step.capture) if (!out.includes(slot)) out.push(slot);
  return out;
}

const typeKey = (t: { id: string; major: number }) => `${t.id}@${t.major}`;
const taskKey = (poi: string, slot: string, param?: string) =>
  param === undefined ? `poi:${poi}:task:${slot}` : `poi:${poi}:task:${slot}:${param}`;

const sentence = (words: string[]) => {
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/** A slot's name for people: its id in sentence case ("Thermal"). */
export const slotLabel = (slot: string) => sentence(slot.split("_"));

/** Each unit as the console shows it (TP §7). */
export const UNIT_TEXT: Readonly<Record<NonNullable<ParamView["unit"]>, string>> = {
  degC: "°C",
  deg: "°",
  s: "s",
  ms: "ms",
  m: "m",
  Hz: "Hz",
  dB: "dB",
  ratio: "",
};

/** The trailing id word each unit makes redundant (`reflected_temp_c`, `interval_ms`). */
const UNIT_WORD: Readonly<Record<NonNullable<ParamView["unit"]>, string>> = {
  degC: "c",
  deg: "deg",
  s: "s",
  ms: "ms",
  m: "m",
  Hz: "hz",
  dB: "db",
  ratio: "ratio",
};

/**
 * A parameter's label (TP §7): its id in sentence case, without a trailing unit
 * word when the parameter has a unit; a one-word id of up to three letters is an
 * abbreviation and is upper-cased ("ROI").
 */
export function paramLabel(name: string, p: Pick<ParamView, "unit">): string {
  const words = name.split("_");
  if (words.length === 1 && name.length <= 3) return name.toUpperCase();
  if (p.unit !== undefined && words.length > 1 && words.at(-1) === UNIT_WORD[p.unit]) words.pop();
  return sentence(words);
}

/** A unit's text, or "" (TP §7). */
export const unitText = (p: Pick<ParamView, "unit">) =>
  p.unit === undefined ? "" : UNIT_TEXT[p.unit];

/** A value with its unit, for messages ("15 s", "25", "0.95"). */
export function valueText(p: Pick<ParamView, "unit">, value: TaskValue): string {
  if (value === null) return "not set";
  const unit = unitText(p);
  return unit === "" ? String(value) : `${value} ${unit}`;
}

function rangeText(p: ParamView): string {
  const lo =
    p.exclusiveMin !== undefined
      ? `${p.exclusiveMin} (not included)`
      : p.min !== undefined
        ? `${p.min}`
        : null;
  const hi =
    p.exclusiveMax !== undefined
      ? `${p.exclusiveMax} (not included)`
      : p.max !== undefined
        ? `${p.max}`
        : null;
  if (lo !== null && hi !== null) return `${lo} to ${hi}`;
  if (lo !== null) return `at least ${lo}`;
  return `at most ${hi ?? ""}`;
}

/** Why a number of the right type is out of range, or null (TP §5). */
function rangeFinding(
  poiId: string,
  slot: string,
  name: string,
  p: ParamView,
  value: number,
): Finding | null {
  if (inBounds(p, value)) return null;
  const label = paramLabel(name, p);
  const id = taskKey(poiId, slot, name);
  const clamp = p.outOfRange === "clamp";
  const at = clampValue(p, value);
  if (at !== null) {
    const side = value < at ? "below" : "above";
    const detail = clamp
      ? `${label} ${valueText(p, value)} is ${side} ${valueText(p, at)}: the robot will use ${valueText(p, at)}`
      : `${label} ${valueText(p, value)} is ${side} ${valueText(p, at)}: the descriptor rejects it`;
    return { rule: "task_param_range", id, severity: clamp ? "warning" : "blocks", detail };
  }
  const detail = clamp
    ? `${label} ${valueText(p, value)} is outside ${rangeText(p)}: the robot clamps it`
    : `${label} ${valueText(p, value)} is outside ${rangeText(p)}: the descriptor rejects it`;
  return { rule: "task_param_range", id, severity: clamp ? "warning" : "blocks", detail };
}

function paramFindings(
  poiId: string,
  slot: string,
  action: NonNullable<SlotView["action"]>,
  params: Record<string, TaskValue>,
): Finding[] {
  const out: Finding[] = [];
  const actionLabel = sentence(action.id.split("_")).toLowerCase();
  for (const [name, value] of Object.entries(params)) {
    const p = action.params[name];
    const id = taskKey(poiId, slot, name);
    if (p === undefined) {
      out.push({
        rule: "task_param_unknown",
        id,
        severity: "blocks",
        detail: action.runLevel.includes(name)
          ? `The ${sentence(name.split("_")).toLowerCase()} is set per run (F-18), not per POI`
          : `${slotLabel(slot)} ${actionLabel} has no setting '${name}'`,
      });
      continue;
    }
    const label = paramLabel(name, p);
    if (p.fixed !== undefined) {
      out.push({
        rule: "task_param_fixed",
        id,
        severity: "blocks",
        detail: `${label} is fixed at ${valueText(p, p.fixed)}`,
      });
      continue;
    }
    if (!typeOk(p, value)) {
      const what =
        value === null
          ? "can't be left unset"
          : p.type === "enum"
            ? `must be one of ${(p.values ?? []).join(", ")}`
            : p.type === "integer"
              ? "must be a whole number"
              : `must be a ${p.type}`;
      out.push({ rule: "task_param_type", id, severity: "blocks", detail: `${label} ${what}` });
      continue;
    }
    if (!p.confirmed) {
      // ADR-0057: no range check under an unconfirmed field; one warning.
      out.push({
        rule: "task_param_unconfirmed",
        id,
        severity: "warning",
        detail: `The format of ${label.length <= 3 ? label : label.toLowerCase()} is unconfirmed`,
      });
      continue;
    }
    if (typeof value === "number") {
      const f = rangeFinding(poiId, slot, name, p, value);
      if (f !== null) out.push(f);
    }
  }
  for (const [name, p] of Object.entries(action.params)) {
    if (p.default === undefined && p.fixed === undefined && !(name in params)) {
      out.push({
        rule: "task_param_required",
        id: taskKey(poiId, slot, name),
        severity: "blocks",
        detail: `Set ${paramLabel(name, p).toLowerCase()}: it has no default`,
      });
    }
  }
  return out;
}

/**
 * The capture settings checks (TP §5). A POI without a type, or whose type is
 * not among `types`, gets none; nor does a capturing slot the kit lacks
 * (F-15b's `aim_slot_unknown` blocks it). Never `inheritable`.
 */
export function taskFindings(
  doc: MapDocument,
  types: readonly SensorPlatformTypeView[],
): Finding[] {
  const out: Finding[] = [];
  const byType = new Map(types.map((t) => [typeKey(t), t]));
  for (const p of doc.pois) {
    if (p.sensorPlatformType === null) continue;
    const type = byType.get(typeKey(p.sensorPlatformType));
    if (type === undefined) continue;
    const slots = new Map(type.slots.map((s) => [s.slot, s]));
    const capturing = capturingSlots(p);
    for (const key of Object.keys(p.tasks)) {
      if (!capturing.includes(key)) {
        out.push({
          rule: "task_slot_stray",
          id: taskKey(p.id, key),
          severity: "blocks",
          detail: `Settings for ${slotLabel(key).toLowerCase()}, which no aim step captures`,
        });
      }
    }
    for (const slot of capturing) {
      const view = slots.get(slot);
      if (view === undefined) continue;
      const label = slotLabel(slot);
      if (view.sensorType === null) {
        out.push({
          rule: "task_sensor_unknown",
          id: taskKey(p.id, slot),
          severity: "blocks",
          detail: `The sensor type of ${label.toLowerCase()} isn't in the catalogue`,
        });
        continue;
      }
      if (view.action === null) {
        out.push({
          rule: "task_no_action",
          id: taskKey(p.id, slot),
          severity: "blocks",
          detail: `${label} has no action to run at a POI`,
        });
        continue;
      }
      const entry = p.tasks[slot];
      if (entry !== undefined && entry.action !== view.action.id) {
        out.push({
          rule: "task_action_unknown",
          id: taskKey(p.id, slot),
          severity: "blocks",
          detail: `${label} has no POI action '${entry.action}'`,
        });
        continue;
      }
      out.push(...paramFindings(p.id, slot, view.action, entry?.params ?? {}));
    }
  }
  return out;
}

const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * The entries a publish stores (TP §3), by POI id: one per capturing slot
 * whose sensor type and POI action are known (the others block publish).
 */
export function poiRowTasks(
  doc: MapDocument,
  types: readonly SensorPlatformTypeView[],
): Map<string, Record<string, VersionTask>> {
  const out = new Map<string, Record<string, VersionTask>>();
  const byType = new Map(types.map((t) => [typeKey(t), t]));
  for (const p of doc.pois) {
    if (p.sensorPlatformType === null) continue;
    const type = byType.get(typeKey(p.sensorPlatformType));
    if (type === undefined) continue;
    const slots = new Map(type.slots.map((s) => [s.slot, s]));
    const tasks: Record<string, VersionTask> = {};
    for (const slot of capturingSlots(p)) {
      const view = slots.get(slot);
      if (view?.sensorType == null || view.action === null) continue;
      const params = p.tasks[slot]?.params ?? {};
      const effective: Record<string, TaskValue> = {};
      for (const [name, param] of Object.entries(view.action.params)) {
        effective[name] =
          param.fixed !== undefined
            ? param.fixed
            : name in params
              ? (params[name] as TaskValue)
              : (param.default ?? null);
      }
      tasks[slot] = {
        action: view.action.id,
        params: sorted(params),
        effective: sorted(effective),
        sensorType: { id: view.sensorType.id, version: view.sensorType.version },
      };
    }
    out.set(p.id, tasks);
  }
  return out;
}

function findPoi(doc: MapDocument, id: string): DocPoi {
  const p = doc.pois.find((x) => x.id === id);
  if (p === undefined) throw new EditRefused("That POI doesn't exist");
  return p;
}

const withTasks = (doc: MapDocument, id: string, tasks: DocPoi["tasks"]): MapDocument => ({
  ...doc,
  pois: doc.pois.map((p) => (p.id === id ? { ...p, tasks } : p)),
});

function withParams(
  tasks: DocPoi["tasks"],
  slot: string,
  action: string,
  params: Record<string, TaskValue>,
): DocPoi["tasks"] {
  const next = { ...tasks };
  if (Object.keys(params).length === 0) delete next[slot];
  else next[slot] = { action, params };
  return next;
}

/**
 * Sets one capture setting (TP §7); a value equal to the default is dropped,
 * so the draft keeps only changed values.
 */
export function setTaskParam(
  doc: MapDocument,
  poiId: string,
  slot: string,
  param: string,
  value: TaskValue,
  slotView: SlotView,
): MapDocument {
  const poi = findPoi(doc, poiId);
  if (!capturingSlots(poi).includes(slot)) {
    throw new EditRefused(`${slotLabel(slot)} doesn't capture at this POI`);
  }
  const action = slotView.action;
  const p = action?.params[param];
  if (action === null || p === undefined) {
    throw new EditRefused(`${slotLabel(slot)} has no setting '${param}'`);
  }
  const entry = poi.tasks[slot];
  const params = { ...(entry?.params ?? {}) };
  if (p.default !== undefined && value === p.default) delete params[param];
  else params[param] = value;
  return withTasks(doc, poiId, withParams(poi.tasks, slot, entry?.action ?? action.id, params));
}

/** Drops one changed capture setting (TP §7). */
export function resetTaskParam(
  doc: MapDocument,
  poiId: string,
  slot: string,
  param: string,
): MapDocument {
  const poi = findPoi(doc, poiId);
  const entry = poi.tasks[slot];
  if (entry === undefined || !(param in entry.params)) return doc;
  const params = { ...entry.params };
  delete params[param];
  return withTasks(doc, poiId, withParams(poi.tasks, slot, entry.action, params));
}

const sameType = (a: DocPoi["sensorPlatformType"], b: DocPoi["sensorPlatformType"]) =>
  a === null || b === null ? a === b : a.id === b.id && a.major === b.major;

/**
 * Settings that no longer apply (TP §7): all of them when the POI's platform
 * type changed, otherwise those of slots no longer capturing.
 */
export function pruneTasks(poi: DocPoi, previousType: DocPoi["sensorPlatformType"]): DocPoi {
  if (!sameType(poi.sensorPlatformType, previousType)) {
    return Object.keys(poi.tasks).length === 0 ? poi : { ...poi, tasks: {} };
  }
  const capturing = new Set(capturingSlots(poi));
  const keys = Object.keys(poi.tasks);
  if (keys.every((k) => capturing.has(k))) return poi;
  return {
    ...poi,
    tasks: Object.fromEntries(Object.entries(poi.tasks).filter(([k]) => capturing.has(k))),
  };
}

/** The slots whose settings an edit removed, for the console's notice. */
export function removedSlots(before: DocPoi | undefined, after: DocPoi | undefined): string[] {
  if (before === undefined) return [];
  const kept = new Set(Object.keys(after?.tasks ?? {}));
  return Object.keys(before.tasks).filter((k) => !kept.has(k));
}
