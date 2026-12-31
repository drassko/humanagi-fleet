/**
 * Descriptor validation (F-11, Technical Plan §2.2–§2.3): JSON Schema 2020-12
 * with Ajv, then the checks a schema cannot express. The `robotModels` check
 * needs the database and runs at import (`services/api/src/provision/sensors.ts`).
 */
import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import descriptorSchema from "../schema/descriptor.schema.json" with { type: "json" };
import platformSchema from "../schema/sensor-platform-type.schema.json" with { type: "json" };
import sensorSchema from "../schema/sensor-type.schema.json" with { type: "json" };
import snapshotSchema from "../schema/assignment-snapshot.schema.json" with { type: "json" };
import { acceptable, covered, escape } from "@humanagi/shared/sensors";
import type { Descriptor, Param, SensorPlatformType, SensorType } from "./types.js";

// Moved to @humanagi/shared/sensors (F-15d); re-exported for compat.ts and the package index.
export { covered, escape };

export interface Issue {
  pointer: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  errors: Issue[];
  warnings: Issue[];
}

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  allowUnionTypes: true,
  // Conditional `required` inside `then`/`else` is valid 2020-12; this check alone is off.
  strictRequired: false,
});
ajv.addSchema([descriptorSchema, sensorSchema, platformSchema, snapshotSchema]);

function compiled(id: string): ValidateFunction {
  const fn = ajv.getSchema(id);
  if (fn === undefined) throw new Error(`schema ${id} not loaded`);
  return fn;
}

const BY_KIND: Record<string, ValidateFunction> = {
  SensorType: compiled(sensorSchema.$id),
  SensorPlatformType: compiled(platformSchema.$id),
};
const SNAPSHOT = compiled(snapshotSchema.$id);
const CALIBRATION = compiled(`${snapshotSchema.$id}#/$defs/calibration`);

function fromAjv(errors: ErrorObject[] | null | undefined): Issue[] {
  return (errors ?? []).map((e) => ({
    pointer: e.instancePath === "" ? "/" : e.instancePath,
    message: e.message ?? e.keyword,
  }));
}

export function validateDescriptor(doc: unknown): ValidationResult {
  const kind =
    doc !== null && typeof doc === "object" ? (doc as { kind?: unknown }).kind : undefined;
  const fn = typeof kind === "string" ? BY_KIND[kind] : undefined;
  if (fn === undefined) {
    return {
      ok: false,
      errors: [{ pointer: "/kind", message: "must be SensorType or SensorPlatformType" }],
      warnings: [],
    };
  }
  if (!fn(doc)) return { ok: false, errors: fromAjv(fn.errors), warnings: [] };
  const d = doc as Descriptor;
  const errors = [...envelopeChecks(d)];
  const warnings: Issue[] = [];
  if (d.kind === "SensorType") {
    errors.push(...sensorTypeChecks(d));
    (d.analysers ?? []).forEach((name, i) =>
      warnings.push({
        pointer: `/analysers/${i}`,
        message: `analyser "${name}" is not defined yet (F-20)`,
      }),
    );
  } else {
    errors.push(...platformTypeChecks(d));
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Validates an assignment snapshot (§4.2), for the platform functions' callers and tests. */
export function validateSnapshot(snapshot: unknown): ValidationResult {
  const ok = SNAPSHOT(snapshot);
  return { ok, errors: ok ? [] : fromAjv(SNAPSHOT.errors), warnings: [] };
}

/** Validates a sensor unit's calibration metadata (§4.1; the snapshot's `calibration`). */
export function validateCalibration(calibration: unknown): ValidationResult {
  const ok = CALIBRATION(calibration);
  return { ok, errors: ok ? [] : fromAjv(CALIBRATION.errors), warnings: [] };
}

/** Check 4: every pointer resolves; a null vendor or model is listed. */
function envelopeChecks(d: Descriptor): Issue[] {
  const errors: Issue[] = [];
  d.unconfirmed.forEach((pointer, i) => {
    if (!resolves(d, pointer)) {
      errors.push({ pointer: `/unconfirmed/${i}`, message: `${pointer} does not resolve` });
    }
  });
  for (const field of ["vendor", "model"] as const) {
    if (d[field] === null && !covered(d.unconfirmed, `/${field}`)) {
      errors.push({ pointer: `/${field}`, message: "is null but not listed in unconfirmed" });
    }
  }
  return errors;
}

/** Checks 1–3 of §2.2, plus `outOfRange` only on a bounded number. */
function sensorTypeChecks(d: SensorType): Issue[] {
  const errors: Issue[] = [];
  const actionIds = new Set(d.actions.map((a) => a.id));
  const opened = new Set(
    d.actions.filter((a) => a.session?.role === "opens").map((a) => a.session?.name),
  );
  d.actions.forEach((a, ai) => {
    const at = `/actions/${ai}`;
    if (a.onAbort !== undefined && !actionIds.has(a.onAbort)) {
      errors.push({ pointer: `${at}/onAbort`, message: `no action "${a.onAbort}"` });
    }
    if (a.session !== undefined && a.session.role !== "opens" && !opened.has(a.session.name)) {
      errors.push({
        pointer: `${at}/session`,
        message: `no action opens session "${a.session.name}"`,
      });
    }
    for (const [name, p] of Object.entries(a.params ?? {})) {
      errors.push(...paramChecks(p, `${at}/params/${escape(name)}`));
    }
  });
  // F-15d (F15d-D10, ADR-0061): a sensor type has at most one POI action, its POI's default task.
  const poi = d.actions.flatMap((a, ai) => (a.scope === "poi" ? [ai] : []));
  for (const ai of poi.slice(1)) {
    errors.push({
      pointer: `/actions/${ai}/scope`,
      message: "a sensor type has at most one POI action",
    });
  }
  return errors;
}

function paramChecks(p: Param, at: string): Issue[] {
  const errors: Issue[] = [];
  const bounded =
    p.min !== undefined ||
    p.max !== undefined ||
    p.exclusiveMin !== undefined ||
    p.exclusiveMax !== undefined;
  if (p.outOfRange !== undefined && !bounded) {
    errors.push({ pointer: `${at}/outOfRange`, message: "is allowed only with a bound" });
  }
  if ("default" in p && !acceptable(p, p.default)) {
    errors.push({ pointer: `${at}/default`, message: "is outside the parameter's bounds or type" });
  }
  if ("fixed" in p && JSON.stringify(p.fixed) !== JSON.stringify(p.default)) {
    errors.push({ pointer: `${at}/fixed`, message: "must equal default" });
  }
  return errors;
}

/** The two mount checks of §2.3. */
function platformTypeChecks(d: SensorPlatformType): Issue[] {
  const errors: Issue[] = [];
  const actuators = new Set((d.actuators ?? []).map((a) => a.id));
  d.slots.forEach((s, i) => {
    const at = `/slots/${i}/mount`;
    if (s.mount.parent !== null && s.mount.parent !== "base" && !actuators.has(s.mount.parent)) {
      errors.push({ pointer: `${at}/parent`, message: `no actuator "${s.mount.parent}"` });
    }
    for (const field of ["parent", "pose"] as const) {
      if (s.mount[field] === null && !covered(d.unconfirmed, `${at}/${field}`)) {
        errors.push({
          pointer: `${at}/${field}`,
          message: "is null but not listed in unconfirmed",
        });
      }
    }
  });
  return errors;
}

function resolves(doc: unknown, pointer: string): boolean {
  let node: unknown = doc;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (node === null || typeof node !== "object" || !(key in node)) return false;
    node = (node as Record<string, unknown>)[key];
  }
  return true;
}
