import { Button, Checkbox, Field, Select, SeverityBadge, TextInput } from "@humanagi/design-system";
import {
  capturingSlots,
  paramLabel,
  slotLabel,
  unitText,
  valueText,
  type DocPoi,
  type Finding,
  type ParamView,
  type SensorPlatformTypeView,
  type TaskValue,
} from "@humanagi/shared/maps/editor";
import { useEffect, useState, type KeyboardEvent } from "react";

/** One change to a POI's capture settings (F-15d TP §7). */
export type TaskEdit =
  | { kind: "set"; slot: string; param: string; value: TaskValue }
  | { kind: "reset"; slot: string; param: string };

export interface CaptureSettingsProps {
  poi: DocPoi;
  /** The POI's sensor platform type, as the view serves it. */
  type: SensorPlatformTypeView;
  /** This POI's findings; the task ones are placed on their fields. */
  findings: Finding[];
  editing: boolean;
  onTask: (edit: TaskEdit) => void;
}

const taskId = (poi: string, slot: string, param?: string) =>
  param === undefined ? `poi:${poi}:task:${slot}` : `poi:${poi}:task:${slot}:${param}`;
const sentence = (id: string) => {
  const text = id.split("_").join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

/**
 * A POI's "Capture settings" (F-15d design TP §7): one block per capturing slot,
 * one field per settable parameter of its sensor type's POI action. Only changed
 * values are stored; text fields commit on blur or Enter. Existing design-system
 * components only (F15d-D12).
 */
export function CaptureSettings({ poi, type, findings, editing, onTask }: CaptureSettingsProps) {
  const slots = new Map(type.slots.map((s) => [s.slot, s]));
  const capturing = capturingSlots(poi).filter((slot) => slots.has(slot));
  // Findings about a slot that no longer captures (only from an outdated client).
  const stray = findings.filter(
    (f) =>
      f.rule === "task_slot_stray" ||
      (f.id.includes(":task:") && !capturing.some((s) => f.id.startsWith(taskId(poi.id, s)))),
  );
  if (capturing.length === 0 && stray.length === 0) return null;
  return (
    <section className="flex flex-col gap-3" aria-label="Capture settings">
      <h3 className="text-h3 text-hf-primary">Capture settings</h3>
      <TaskFindings findings={stray} />
      {capturing.map((slot) => {
        const view = slots.get(slot);
        if (view === undefined) return null;
        const own = findings.filter((f) => f.id === taskId(poi.id, slot));
        const name = view.sensorType?.name ?? slotLabel(slot);
        const action = view.action;
        const params = Object.entries(action?.params ?? {});
        return (
          <fieldset
            key={slot}
            className="flex flex-col gap-2 rounded-md border border-hf-subtle p-2"
          >
            <legend className="px-1 text-body-strong text-hf-primary">
              {action === null ? name : `${name}: ${sentence(action.id)}`}
              {action !== null && params.length === 0 ? (
                <span className="text-hf-secondary"> · No settings</span>
              ) : null}
            </legend>
            <TaskFindings findings={own} />
            {params.map(([param, p]) => (
              <Setting
                key={param}
                param={param}
                p={p}
                stored={poi.tasks[slot]?.params}
                findings={findings.filter((f) => f.id === taskId(poi.id, slot, param))}
                editing={editing}
                onSet={(value) => onTask({ kind: "set", slot, param, value })}
                onReset={() => onTask({ kind: "reset", slot, param })}
              />
            ))}
          </fieldset>
        );
      })}
    </section>
  );
}

interface SettingProps {
  param: string;
  p: ParamView;
  stored: Record<string, TaskValue> | undefined;
  findings: Finding[];
  editing: boolean;
  onSet: (value: TaskValue) => void;
  onReset: () => void;
}

function Setting({ param, p, stored, findings, editing, onSet, onReset }: SettingProps) {
  const label = paramLabel(param, p);
  const unit = unitText(p);
  if (p.fixed !== undefined) {
    return (
      <p className="text-body text-hf-primary">
        {label} <span className="font-data text-data">{valueText(p, p.fixed)}</span>, fixed
      </p>
    );
  }
  const changed = stored !== undefined && param in stored;
  const value: TaskValue = changed ? (stored[param] as TaskValue) : (p.default ?? null);
  const blocking = findings.find((f) => f.severity === "blocks");
  const warnings = findings.filter((f) => f.severity === "warning");
  const help = [
    changed ? `Changed from default (${valueText(p, p.default ?? null)})` : null,
    ...warnings.map((w) => w.detail),
  ]
    .filter((x): x is string => x !== null)
    .join(". ");
  const fieldProps = {
    label,
    ...(unit === "" ? {} : { unit }),
    ...(help === "" ? {} : { help }),
    ...(blocking === undefined ? {} : { error: blocking.detail }),
  };
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Control
            p={p}
            value={value}
            editing={editing}
            fieldProps={fieldProps}
            onSet={onSet}
            onReset={onReset}
          />
        </div>
        {warnings.length > 0 ? <SeverityBadge severity="warning" /> : null}
      </div>
      <div className="flex items-center gap-3">
        {p.nullable === true && editing ? (
          <label className="flex items-center gap-2 text-small text-hf-primary">
            <Checkbox
              aria-label={`${label} not set`}
              checked={value === null}
              onCheckedChange={(on) => {
                if (on) onSet(null);
              }}
            />
            Not set
          </label>
        ) : null}
        {changed && editing ? (
          <Button size="sm" variant="ghost" onClick={onReset}>
            {`Reset ${label.length <= 3 ? label : label.toLowerCase()}`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

interface ControlProps {
  p: ParamView;
  value: TaskValue;
  editing: boolean;
  fieldProps: { label: string; unit?: string; help?: string; error?: string };
  onSet: (value: TaskValue) => void;
  onReset: () => void;
}

function Control({ p, value, editing, fieldProps, onSet, onReset }: ControlProps) {
  // Without the lease every setting reads as text in a read-only input (TP §7).
  if (!editing && p.type !== "number" && p.type !== "integer" && p.type !== "string") {
    return (
      <Field {...fieldProps}>
        <TextInput value={value === null ? "" : String(value)} placeholder="Not set" />
      </Field>
    );
  }
  if (p.type === "enum") {
    return (
      <Field {...fieldProps}>
        <Select
          options={(p.values ?? []).map((v) => ({ value: v, label: v }))}
          value={typeof value === "string" ? value : null}
          onValueChange={onSet}
          placeholder="Not set"
        />
      </Field>
    );
  }
  if (p.type === "boolean") {
    return (
      <Field {...fieldProps}>
        <Checkbox checked={value === true} onCheckedChange={onSet} />
      </Field>
    );
  }
  return (
    <TextSetting
      p={p}
      value={value}
      editing={editing}
      fieldProps={fieldProps}
      onSet={onSet}
      onReset={onReset}
    />
  );
}

/** A number or text setting held locally and committed on blur or Enter (TP §7). */
function TextSetting({ p, value, editing, fieldProps, onSet, onReset }: ControlProps) {
  const shown = value === null ? "" : String(value);
  const [text, setText] = useState(shown);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    setText(shown);
    setProblem(null);
  }, [shown]);
  const commit = () => {
    if (!editing || text === shown) return;
    const trimmed = text.trim();
    if (trimmed === "") {
      setProblem(null);
      onReset();
      return;
    }
    if (p.type === "string") {
      setProblem(null);
      onSet(text);
      return;
    }
    const n = Number(trimmed.replace(",", "."));
    if (!Number.isFinite(n)) {
      setProblem("Enter a number");
      return;
    }
    setProblem(null);
    onSet(n);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter") commit();
  };
  const props = problem === null ? fieldProps : { ...fieldProps, error: problem };
  return (
    <div onBlur={commit} onKeyDown={onKeyDown}>
      <Field {...props}>
        <TextInput
          value={text}
          {...(editing ? { onValueChange: setText } : { placeholder: "Not set" })}
        />
      </Field>
    </div>
  );
}

function TaskFindings({ findings }: { findings: Finding[] }) {
  if (findings.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1">
      {findings.map((f) => (
        <li key={`${f.rule}:${f.id}`} className="text-small text-hf-primary">
          <span className="text-label uppercase text-hf-secondary">
            {f.severity === "blocks" ? "Blocks" : "Warning"}
          </span>{" "}
          {f.detail}
        </li>
      ))}
    </ul>
  );
}
