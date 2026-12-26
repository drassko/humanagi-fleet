import { Button, Dialog } from "@humanagi/design-system";
import { useState } from "react";

export interface LevelPickerProps {
  /** The candidate node heights (m), nearest the estimate first; null closes the picker. */
  candidates: number[] | null;
  onChoose: (z: number) => void;
  onCancel: () => void;
}

/**
 * Asks which level a node is on, where its cell has more than one level within
 * 3 m of the estimate (F-15a design §4; plan item 33). Heights are node heights
 * (ground plus the robot's height), in metres, in data style.
 */
export function LevelPicker({ candidates, onChoose, onCancel }: LevelPickerProps) {
  const [chosen, setChosen] = useState(0);
  const open = candidates !== null;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="Which level is the node on?"
      description="The scan has more than one walkable surface here. Choose the one the robot drives on."
      footer={
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={() => onChoose(candidates?.[chosen] ?? 0)}>
            Use this level
          </Button>
        </>
      }
    >
      <fieldset className="flex flex-col gap-2">
        <legend className="text-label uppercase text-hf-secondary">
          Level · height of the node
        </legend>
        {(candidates ?? []).map((z, i) => (
          <label key={z} className="flex items-center gap-2 text-body text-hf-primary">
            <input
              type="radio"
              name="level"
              checked={chosen === i}
              onChange={() => setChosen(i)}
              className="size-4"
            />
            <span className="font-data text-data">{z.toFixed(2)} m</span>
            {i === 0 ? (
              <span className="text-small text-hf-muted">nearest the estimate</span>
            ) : null}
          </label>
        ))}
      </fieldset>
    </Dialog>
  );
}
