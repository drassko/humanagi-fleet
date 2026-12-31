import { Button, Checkbox, Field, Select, TextInput } from "@humanagi/design-system";
import type {
  AimStep,
  DocPoi,
  Finding,
  SensorPlatformTypeView,
} from "@humanagi/shared/maps/editor";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { CaptureSettings, type TaskEdit } from "./CaptureSettings";

export interface PoiPanelProps {
  poi: DocPoi;
  /** Route nodes the POI can move to (reachable, without another POI), by id and name. */
  nodes: { id: number; name: string | null }[];
  types: SensorPlatformTypeView[];
  /** This POI's findings (TP §4), shown beside the fields they concern. */
  findings: Finding[];
  editing: boolean;
  onRename: (name: string) => void;
  onMove: (nodeId: number) => void;
  onAim: (type: { id: string; major: number } | null, steps: AimStep[]) => void;
  onDelete: () => void;
  /** F-15d: a change to the POI's capture settings. */
  onTask: (edit: TaskEdit) => void;
}

/** The panel's closing sentence (F-15b TP §5): aims act only through missions sent from the platform. */
export const AIM_SCOPE =
  "Missions sent from the platform use this aim. Missions written on the robot don't.";

const typeKey = (t: { id: string; major: number }) => `${t.id}@${t.major}`;
/** A step without one of its optional parts. */
function without(step: AimStep, key: "gimbal" | "bodyPitchDeg"): AimStep {
  const copy: AimStep = { ...step };
  delete copy[key];
  return copy;
}

const num = (s: string): number | null => {
  const v = Number(s.replace(",", "."));
  return s.trim() === "" || !Number.isFinite(v) ? null : v;
};

/**
 * A POI's properties (F-15b design TP §5; plan item 13): name, node, sensor platform type,
 * and its aim as ordered steps, each angle labelled with its sign. Findings sit beside the
 * field they concern; the rays on the map are labelled "Field of view unknown".
 */
export function PoiPanel(props: PoiPanelProps) {
  const { poi, nodes, types, findings, editing, onRename, onMove, onAim, onDelete, onTask } = props;
  const type =
    poi.sensorPlatformType === null
      ? null
      : (types.find((t) => typeKey(t) === typeKey(poi.sensorPlatformType!)) ?? null);
  const chosen =
    poi.sensorPlatformType ?? (types[0] ? { id: types[0].id, major: types[0].major } : null);
  const slots = type?.slots.map((s) => s.slot) ?? types[0]?.slots.map((s) => s.slot) ?? [];
  const stepFindings = (i: number) => findings.filter((f) => f.id.endsWith(`:${i + 1}`));
  // Task findings (F-15d) sit on their capture settings fields, not here.
  const poiFindings = findings.filter((f) => !/:\d+$/.test(f.id) && !f.id.includes(":task:"));
  const setSteps = (steps: AimStep[]) => onAim(steps.length === 0 ? null : chosen, steps);
  const change = (i: number, step: AimStep) =>
    setSteps(poi.aim.map((s, j) => (j === i ? step : s)));
  const swap = (i: number, j: number) => {
    const next = [...poi.aim];
    const [a, b] = [next[i], next[j]];
    if (a === undefined || b === undefined) return;
    next[i] = b;
    next[j] = a;
    setSteps(next);
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-body text-hf-primary">
        POI on node <span className="font-data text-data">{poi.nodeId}</span>
      </p>
      <Field label="Name">
        <TextInput value={poi.name} {...(editing ? { onValueChange: onRename } : {})} />
      </Field>
      <Field label="Node">
        <Select
          options={nodes.map((n) => ({
            value: String(n.id),
            label: n.name === null || n.name === "" ? `Node ${n.id}` : `Node ${n.id} · ${n.name}`,
          }))}
          value={String(poi.nodeId)}
          onValueChange={(v) => editing && onMove(Number(v))}
        />
      </Field>
      <Field label="Sensor kit">
        <Select
          options={types.map((t) => ({ value: typeKey(t), label: `${t.id} ${t.major}` }))}
          value={chosen === null ? null : typeKey(chosen)}
          onValueChange={(v) => {
            const t = types.find((x) => typeKey(x) === v);
            if (editing && t !== undefined && poi.aim.length > 0)
              onAim({ id: t.id, major: t.major }, poi.aim);
          }}
          placeholder="No kit"
        />
      </Field>
      <FindingList findings={poiFindings} />
      <h3 className="text-h3 text-hf-primary">Aim</h3>
      <p className="text-small text-hf-secondary">
        Steps run in order. Angles are relative to the robot standing at the node with its heading.
        Each step that captures shows as a ray on the map: field of view unknown.
      </p>
      {poi.aim.map((step, i) => (
        <fieldset key={i} className="flex flex-col gap-2 rounded-md border border-hf-subtle p-2">
          <legend className="px-1 text-label uppercase text-hf-secondary">Step {i + 1}</legend>
          <div className="grid grid-cols-3 gap-2">
            <Field label="Pan · ° (+ turns right)">
              <TextInput
                value={step.gimbal === undefined ? "" : String(step.gimbal.panDeg)}
                {...(editing
                  ? {
                      onValueChange: (v: string) => {
                        const n = num(v);
                        change(
                          i,
                          n === null
                            ? without(step, "gimbal")
                            : {
                                ...step,
                                gimbal: { panDeg: n, tiltDeg: step.gimbal?.tiltDeg ?? 0 },
                              },
                        );
                      },
                    }
                  : {})}
              />
            </Field>
            <Field label="Tilt · ° (+ looks up)">
              <TextInput
                value={step.gimbal === undefined ? "" : String(step.gimbal.tiltDeg)}
                {...(editing
                  ? {
                      onValueChange: (v: string) => {
                        const n = num(v);
                        if (n !== null)
                          change(i, {
                            ...step,
                            gimbal: { panDeg: step.gimbal?.panDeg ?? 0, tiltDeg: n },
                          });
                      },
                    }
                  : {})}
              />
            </Field>
            <Field label="Body pitch · ° (+ nose down)">
              <TextInput
                value={step.bodyPitchDeg === undefined ? "" : String(step.bodyPitchDeg)}
                {...(editing
                  ? {
                      onValueChange: (v: string) => {
                        const n = num(v);
                        change(
                          i,
                          n === null ? without(step, "bodyPitchDeg") : { ...step, bodyPitchDeg: n },
                        );
                      },
                    }
                  : {})}
              />
            </Field>
          </div>
          <div
            className="flex flex-wrap gap-3"
            role="group"
            aria-label={`Step ${i + 1} captures with`}
          >
            {slots.map((slot) => (
              <label key={slot} className="flex items-center gap-2 text-body text-hf-primary">
                <Checkbox
                  aria-label={`Step ${i + 1} captures with ${slot}`}
                  checked={step.capture.includes(slot)}
                  onCheckedChange={(on) =>
                    editing &&
                    change(i, {
                      ...step,
                      capture: on
                        ? [...step.capture, slot]
                        : step.capture.filter((x) => x !== slot),
                    })
                  }
                />
                {slot}
              </label>
            ))}
          </div>
          <FindingList findings={stepFindings(i)} />
          {editing ? (
            <div className="flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                icon={ArrowUp}
                aria-label={`Move step ${i + 1} up`}
                onClick={() => swap(i, i - 1)}
                {...(i === 0 ? { disabledReason: "Already first" } : {})}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={ArrowDown}
                aria-label={`Move step ${i + 1} down`}
                onClick={() => swap(i, i + 1)}
                {...(i === poi.aim.length - 1 ? { disabledReason: "Already last" } : {})}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={Trash2}
                aria-label={`Remove step ${i + 1}`}
                onClick={() => setSteps(poi.aim.filter((_, j) => j !== i))}
              />
            </div>
          ) : null}
        </fieldset>
      ))}
      {editing ? (
        <Button
          icon={Plus}
          onClick={() => setSteps([...poi.aim, { capture: [] }])}
          {...(chosen === null
            ? { disabledReason: "The tenant holds no sensor kit" }
            : poi.aim.length >= 8
              ? { disabledReason: "An aim has at most 8 steps" }
              : {})}
        >
          Add step
        </Button>
      ) : null}
      {type !== null ? (
        <CaptureSettings
          poi={poi}
          type={type}
          findings={findings.filter((f) => f.id.includes(":task:"))}
          editing={editing}
          onTask={onTask}
        />
      ) : null}
      <p className="text-small text-hf-secondary">{AIM_SCOPE}</p>
      {editing ? (
        <Button variant="danger" onClick={onDelete}>
          Delete POI {poi.name}
        </Button>
      ) : null}
    </div>
  );
}

function FindingList({ findings }: { findings: Finding[] }) {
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
