import { Button, Dialog, Field, Notice, Select, TextInput } from "@humanagi/design-system";
import { useState } from "react";
import { ApiError } from "../people-api";
import { modelSpecsText, robotRefusalText, type Robot, type RobotModel } from "./robots-api";

const ROLES = [
  { value: "inspection", label: "Inspection" },
  { value: "guide", label: "Meet & Greet guide" },
];

/** Register a robot at a site (F-07, Technical Plan §10). */
export function RegisterRobotDialog({
  siteName,
  models,
  open,
  onOpenChange,
  onSave,
}: {
  siteName: string;
  models: RobotModel[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (values: {
    name: string;
    modelId: string;
    hardwareSerial: string;
    role: Robot["role"];
    legacyName?: string;
  }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [modelId, setModelId] = useState<string | null>(null);
  const selectedModel = models.find((m) => m.id === modelId);
  const [serial, setSerial] = useState("");
  const [role, setRole] = useState<Robot["role"] | null>(null);
  const [legacy, setLegacy] = useState("");
  const [errors, setErrors] = useState<
    Partial<Record<"name" | "model" | "serial" | "role", string>>
  >({});
  const [failure, setFailure] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const next: typeof errors = {};
    if (name.trim() === "") next.name = "Enter the robot's name, for example Q-07.";
    if (modelId === null) next.model = "Choose the robot's model.";
    if (serial.trim() === "") next.serial = "Enter the serial number printed on the robot.";
    if (role === null) next.role = "Choose what the robot does.";
    setErrors(next);
    if (Object.keys(next).length > 0 || modelId === null || role === null) return;
    setSaving(true);
    setFailure(null);
    try {
      await onSave({
        name: name.trim(),
        modelId,
        hardwareSerial: serial.trim(),
        role,
        ...(legacy.trim() === "" ? {} : { legacyName: legacy.trim() }),
      });
      onOpenChange(false);
    } catch (err) {
      setFailure(err);
    } finally {
      setSaving(false);
    }
  };

  const err = (k: keyof typeof errors) => (errors[k] === undefined ? {} : { error: errors[k] });
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      dismissible={!saving}
      title={`Register a robot at ${siteName}`}
      footer={
        <>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            Register robot
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {failure === null ? null : (
          <Notice
            tone="error"
            title="Robot not registered"
            {...(failure instanceof ApiError && failure.requestId !== undefined
              ? { requestId: failure.requestId }
              : {})}
          >
            {robotRefusalText(failure)}
          </Notice>
        )}
        <Field label="Name" required {...err("name")}>
          <TextInput value={name} onValueChange={setName} placeholder="Q-07" />
        </Field>
        <Field
          label="Model"
          required
          {...(errors.model === undefined
            ? {
                help: `Physical specs: ${
                  selectedModel === undefined
                    ? "shown once a model is chosen"
                    : modelSpecsText(selectedModel)
                }`,
              }
            : { error: errors.model })}
        >
          <Select
            options={models.map((m) => ({ value: m.id, label: `${m.code} · ${m.name}` }))}
            value={modelId}
            onValueChange={setModelId}
            placeholder="Choose a model"
          />
        </Field>
        <Field label="Serial number" required {...err("serial")}>
          <TextInput value={serial} onValueChange={setSerial} />
        </Field>
        <Field label="Role" required {...err("role")}>
          <Select
            options={ROLES}
            value={role}
            onValueChange={(v) => setRole(v as Robot["role"])}
            placeholder="Choose a role"
          />
        </Field>
        <Field
          label="Legacy name"
          help="Today's agent ROBOT_ID, for example HGI-A2W. Shown only; never used to sign in."
        >
          <TextInput value={legacy} onValueChange={setLegacy} />
        </Field>
      </div>
    </Dialog>
  );
}
