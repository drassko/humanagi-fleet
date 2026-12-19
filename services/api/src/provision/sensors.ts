/**
 * The sensor host commands (F-11, Technical Plan §5), run in the one-shot
 * `provision` container under the platform login:
 *
 *   catalogue:import [--file -]
 *   sensor:register-unit --type <id> (--serial <s> | --asset-tag <t>) [--calibration -]
 *   sensor:register-kit --type <id> --label <l> [--member <slot>=<sensor unit id>]…
 *   sensor:assign --kit <id or label> --tenant <tenant id>
 *   sensor:withdraw --kit <id or label>
 *   sensor:retire (--sensor-unit <id> | --kit <id or label>)
 *   sensor:list
 *
 * Every command except `sensor:list` audits as actor `system`, with
 * `details.command` and, when given, `--performed-by` (a label, never an
 * identity) on the platform chain only. Refusals are `ProvisionRefused`; the
 * command line maps them to exit 1 (cli.ts).
 */
import {
  DescriptorParseError,
  majorMinor,
  parseDescriptor,
  planImport,
  validateCalibration,
  validateDescriptor,
  type Descriptor,
  type Origin,
  type SensorPlatformType,
} from "@humanagi/sensor-schema";
import { loadDescriptorDir } from "@humanagi/sensor-schema/node";
import type { CommandSource } from "../audit/actions.js";
import type { Query } from "../db/index.js";
import type { PlatformContext, PlatformDb } from "../db/platform.js";
import {
  callAssign,
  callWithdraw,
  findKit,
  findSensorUnit,
  insertDescriptor,
  insertKit,
  insertSensorUnit,
  latestDescriptor,
  listCatalogue,
  retireKit,
  retireSensorUnit,
  robotModelCodes,
  storedCatalogue,
} from "../db/sensors-platform.js";
import { ProvisionRefused } from "./refused.js";

/** The sensor commands: the audited ones are sources in the audit registry. */
export type SensorCommand =
  | Extract<
      CommandSource,
      | "catalogue:import"
      | "sensor:register-unit"
      | "sensor:register-kit"
      | "sensor:assign"
      | "sensor:withdraw"
      | "sensor:retire"
    >
  | "sensor:list";

export const SENSOR_COMMANDS: readonly SensorCommand[] = [
  "catalogue:import",
  "sensor:register-unit",
  "sensor:register-kit",
  "sensor:assign",
  "sensor:withdraw",
  "sensor:retire",
  "sensor:list",
];

export type SensorValues = Readonly<Record<string, string | readonly string[]>>;

export interface SensorCommandContext {
  platformDb: PlatformDb;
  /** Standard input, read in full when `--file -` or `--calibration -` is given. */
  stdin: string;
  out: (line: string) => void;
  requestId: string;
  /** The shipped descriptor directory (LAUNCH_DESCRIPTORS_DIR); injectable for tests. */
  descriptorsDir: string;
  json: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function one(values: SensorValues, name: string): string | undefined {
  const v = values[name];
  return typeof v === "string" ? v : undefined;
}

function many(values: SensorValues, name: string): readonly string[] {
  const v = values[name];
  return v === undefined ? [] : typeof v === "string" ? [v] : v;
}

/** Runs one sensor command; throws `ProvisionRefused` on a refusal. */
export async function runSensorCommand(
  command: SensorCommand,
  values: SensorValues,
  ctx: SensorCommandContext,
): Promise<void> {
  const platformCtx: PlatformContext = { requestId: ctx.requestId, actor: { kind: "system" } };
  const performedBy = one(values, "performed-by");
  const label = performedBy === undefined ? {} : { performed_by: performedBy };
  const tx = <T>(fn: (q: Query) => Promise<T>) => ctx.platformDb.platformTx(platformCtx, fn);
  const print = (json: unknown, text: string[]) => {
    if (ctx.json) ctx.out(JSON.stringify(json));
    else for (const line of text) ctx.out(line);
  };

  switch (command) {
    case "catalogue:import": {
      const fromStdin = one(values, "file") === "-";
      const origin: Origin = fromStdin ? "operator" : "release";
      const files = fromStdin
        ? [{ file: "standard input", text: ctx.stdin }]
        : await loadDescriptorDir(ctx.descriptorsDir);
      const batch = readDescriptors(files);
      const result = await tx(async (q) => {
        // One import at a time decides against the stored catalogue (§2.4).
        await q.query("SELECT pg_advisory_xact_lock(hashtextextended('sensor-catalogue', 0))");
        const models = await robotModelCodes(q);
        const unknownModels = batch
          .filter((d): d is SensorPlatformType => d.kind === "SensorPlatformType")
          .flatMap((d) => d.robotModels.filter((m) => !models.has(m)).map((m) => `${d.id}: ${m}`));
        if (unknownModels.length > 0) {
          throw new ProvisionRefused("unknown-robot-model", undefined, { details: unknownModels });
        }
        const plan = await planImport(await storedCatalogue(q), batch, origin);
        const first = plan.refused[0];
        if (first !== undefined) {
          throw new ProvisionRefused(first.code, undefined, {
            details: plan.refused.flatMap((r) =>
              r.reasons.length === 0
                ? [`${r.id} ${r.version}: ${r.code}`]
                : r.reasons.map((reason) => `${r.id} ${r.version}: ${reason}`),
            ),
          });
        }
        const stored = [];
        for (const { descriptor: d, sha256 } of plan.store) {
          const { major, minor } = majorMinor(d.version);
          const uid = await insertDescriptor(q, d, major, minor, sha256, origin);
          q.audit({
            action: "sensors.descriptor.imported",
            target: { kind: "sensor_descriptor", id: uid },
            details: { command, id: d.id, version: d.version, origin, sha256, ...label },
          });
          stored.push({ id: d.id, version: d.version, sha256 });
        }
        return {
          stored,
          unchanged: plan.unchanged.map((d) => ({ id: d.id, version: d.version })),
        };
      });
      print(result, [
        `${result.stored.length} stored, ${result.unchanged.length} unchanged`,
        ...result.stored.map((s) => `  ${s.id} ${s.version}`),
      ]);
      return;
    }

    case "sensor:register-unit": {
      const typeId = required(values, "type");
      const serial = one(values, "serial");
      const assetTag = one(values, "asset-tag");
      const calibration = one(values, "calibration") === "-" ? readCalibration(ctx.stdin) : null;
      const result = await tx(async (q) => {
        const type = await latestDescriptor(q, typeId);
        if (type === null || type.body.kind !== "SensorType") {
          throw new ProvisionRefused("unknown-type", undefined, { details: [typeId] });
        }
        const identifierKind = serial !== undefined ? "vendor_serial" : "asset_tag";
        const identifier = serial ?? assetTag ?? "";
        const id = await insertSensorUnit(q, {
          typeId,
          typeMajor: type.major,
          vendor: type.body.vendor,
          identifierKind,
          identifier,
          calibration,
        });
        q.audit({
          action: "sensors.unit.registered",
          target: { kind: "sensor_unit", id },
          details: {
            command,
            type_id: typeId,
            type_major: type.major,
            identifier_kind: identifierKind,
            ...label,
          },
        });
        return {
          id,
          type: typeId,
          major: type.major,
          vendor: type.body.vendor,
          identifierKind,
          identifier,
        };
      });
      print(result, [result.id]);
      return;
    }

    case "sensor:register-kit": {
      const typeId = required(values, "type");
      const kitLabel = required(values, "label");
      const wanted = many(values, "member").map(parseMember);
      const result = await tx(async (q) => {
        const type = await latestDescriptor(q, typeId);
        if (type === null || type.body.kind !== "SensorPlatformType") {
          throw new ProvisionRefused("unknown-type", undefined, { details: [typeId] });
        }
        const slots = new Map(type.body.slots.map((s) => [s.slot, s.sensorType]));
        const seen = new Set<string>();
        for (const m of wanted) {
          const slotType = slots.get(m.slot);
          if (slotType === undefined || seen.has(m.slot)) {
            throw new ProvisionRefused("slot-mismatch", undefined, {
              details: [`${m.slot}: ${slotType === undefined ? "no such slot" : "given twice"}`],
            });
          }
          seen.add(m.slot);
          const unit = UUID.test(m.sensorUnitId) ? await findSensorUnit(q, m.sensorUnitId) : null;
          if (unit === null) {
            throw new ProvisionRefused("unit-not-found", undefined, { details: [m.sensorUnitId] });
          }
          if (unit.retiredAt !== null) {
            throw new ProvisionRefused("unit-retired", undefined, { details: [m.sensorUnitId] });
          }
          if (unit.typeId !== slotType.id || unit.typeMajor !== slotType.major) {
            throw new ProvisionRefused("slot-mismatch", undefined, {
              details: [`${m.slot}: expects ${slotType.id}@${slotType.major}`],
            });
          }
          if (unit.kitId !== null) {
            throw new ProvisionRefused("unit-in-kit", undefined, { details: [m.sensorUnitId] });
          }
        }
        const id = await insertKit(q, { typeId, typeMajor: type.major, label: kitLabel }, wanted);
        q.audit({
          action: "sensors.platform_unit.registered",
          target: { kind: "sensor_platform_unit", id },
          details: {
            command,
            type_id: typeId,
            type_major: type.major,
            label: kitLabel,
            member_count: wanted.length,
            ...label,
          },
        });
        return { id, label: kitLabel, members: wanted };
      });
      print(result, [result.id]);
      return;
    }

    case "sensor:assign": {
      const tenantId = required(values, "tenant");
      if (!UUID.test(tenantId)) throw new ProvisionRefused("tenant-not-found");
      const kitRef = required(values, "kit");
      let assignmentId = "";
      await tx(async (q) => {
        const kit = await findKit(q, kitRef);
        if (kit === null)
          throw new ProvisionRefused("unit-not-found", undefined, { details: [kitRef] });
        if (kit.retiredAt !== null) throw new ProvisionRefused("unit-retired");
        if (kit.currentAssignmentId !== null) throw new ProvisionRefused("unit-held");
        const ref = q.audit({
          action: "sensors.platform_unit.assigned",
          target: { kind: "sensor_platform_unit", id: kit.id },
          details: { command, tenant_id: tenantId, ...label },
        });
        // The tenant-chain entry names this platform row (§4.3).
        q.afterAudit(async (tail) => {
          assignmentId = await callAssign(tail, tenantId, kit.id, ctx.requestId, tail.seqOf(ref));
        });
      });
      print({ assignmentId, tenantId }, [assignmentId]);
      return;
    }

    case "sensor:withdraw": {
      const kitRef = required(values, "kit");
      let withdrawn = { assignmentId: "", endedAttachment: false };
      await tx(async (q) => {
        const kit = await findKit(q, kitRef);
        if (kit === null)
          throw new ProvisionRefused("unit-not-found", undefined, { details: [kitRef] });
        if (kit.currentTenantId === null) throw new ProvisionRefused("not-assigned");
        const ref = q.audit({
          action: "sensors.platform_unit.withdrawn",
          target: { kind: "sensor_platform_unit", id: kit.id },
          details: { command, tenant_id: kit.currentTenantId, ...label },
        });
        q.afterAudit(async (tail) => {
          withdrawn = await callWithdraw(tail, kit.id, ctx.requestId, tail.seqOf(ref));
        });
      });
      print(withdrawn, [
        withdrawn.assignmentId,
        ...(withdrawn.endedAttachment ? ["Attachment ended."] : []),
      ]);
      return;
    }

    case "sensor:retire": {
      const unitRef = one(values, "sensor-unit");
      const kitRef = one(values, "kit");
      const retiredId = await tx(async (q) => {
        if (unitRef !== undefined) {
          const unit = UUID.test(unitRef) ? await findSensorUnit(q, unitRef) : null;
          if (unit === null)
            throw new ProvisionRefused("unit-not-found", undefined, { details: [unitRef] });
          if (unit.retiredAt !== null) throw new ProvisionRefused("unit-retired");
          if (unit.kitHolder !== null) throw new ProvisionRefused("unit-held");
          await retireSensorUnit(q, unit.id);
          q.audit({
            action: "sensors.unit.retired",
            target: { kind: "sensor_unit", id: unit.id },
            details: { command, ...label },
          });
          return unit.id;
        }
        const ref = kitRef ?? "";
        const kit = await findKit(q, ref);
        if (kit === null)
          throw new ProvisionRefused("unit-not-found", undefined, { details: [ref] });
        if (kit.retiredAt !== null) throw new ProvisionRefused("unit-retired");
        if (kit.currentAssignmentId !== null) throw new ProvisionRefused("unit-held");
        const released = await retireKit(q, kit.id);
        q.audit({
          action: "sensors.platform_unit.retired",
          target: { kind: "sensor_platform_unit", id: kit.id },
          details: { command, released_members: released, ...label },
        });
        return kit.id;
      });
      print({ id: retiredId }, [retiredId]);
      return;
    }

    case "sensor:list": {
      const catalogue = await tx((q) => listCatalogue(q));
      print(catalogue, [
        "Types:",
        ...catalogue.types.map((t) => `  ${t.id} ${t.version} (${t.kind}, ${t.origin})`),
        "Sensor units:",
        ...catalogue.sensorUnits.map(
          (u) =>
            `  ${u.id} ${u.type}@${u.major} ${u.identifierKind === "asset_tag" ? "tag" : "serial"} ${u.identifier}${u.retired ? " (retired)" : ""}`,
        ),
        "Kits:",
        ...catalogue.kits.map(
          (k) =>
            `  ${k.id} "${k.label}" ${k.type}@${k.major} ${k.members.length} members${k.retired ? " (retired)" : ""}${k.currentTenantId === null ? "" : ` held by ${k.currentTenantId}`}`,
        ),
      ]);
      return;
    }
  }
}

function required(values: SensorValues, name: string): string {
  const v = one(values, name);
  if (v === undefined || v === "") throw new Error(`--${name} is required`);
  return v;
}

/** `<slot>=<sensor unit id>`. */
function parseMember(raw: string): { slot: string; sensorUnitId: string } {
  const at = raw.indexOf("=");
  if (at <= 0) {
    throw new ProvisionRefused("slot-mismatch", undefined, {
      details: [`--member ${raw}: expected <slot>=<sensor unit id>`],
    });
  }
  return { slot: raw.slice(0, at), sensorUnitId: raw.slice(at + 1) };
}

function readDescriptors(files: readonly { file: string; text: string }[]): Descriptor[] {
  const details: string[] = [];
  const docs: Descriptor[] = [];
  for (const { file, text } of files) {
    let doc: unknown;
    try {
      doc = parseDescriptor(text);
    } catch (err) {
      if (!(err instanceof DescriptorParseError)) throw err;
      details.push(`${file}: ${err.message}`);
      continue;
    }
    const result = validateDescriptor(doc);
    if (!result.ok) {
      for (const e of result.errors) details.push(`${file} ${e.pointer}: ${e.message}`);
      continue;
    }
    docs.push(doc as Descriptor);
  }
  if (details.length > 0) throw new ProvisionRefused("descriptor-invalid", undefined, { details });
  return docs;
}

function readCalibration(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProvisionRefused("descriptor-invalid", "Calibration metadata is not JSON");
  }
  const result = validateCalibration(value);
  if (!result.ok) {
    throw new ProvisionRefused("descriptor-invalid", "Calibration metadata not valid", {
      details: result.errors.map((e) => `${e.pointer}: ${e.message}`),
    });
  }
  return value;
}
