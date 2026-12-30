import { Button, Field, TextInput } from "@humanagi/design-system";
import { useState } from "react";

export interface PickableNode {
  id: number;
  name: string | null;
}

/**
 * The via-point picker (F-17b TP §10): the list and keyboard way to add a
 * via-point, searchable by node id and name, as `PoiPicker` is for POIs. While
 * it is open, a node clicked on the map is picked too.
 */
export function NodePicker({
  nodes,
  exclude,
  legName,
  onPick,
  onClose,
}: {
  nodes: readonly PickableNode[];
  /** Nodes that cannot be via-points here (the leg's own ends). */
  exclude: ReadonlySet<number>;
  legName: string;
  onPick: (nodeId: number) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = nodes
    .filter((n) => !exclude.has(n.id))
    .filter((n) => q === "" || String(n.id).includes(q) || (n.name ?? "").toLowerCase().includes(q))
    .slice(0, 50);
  return (
    <section
      aria-label={`Add a via-point to the leg to ${legName}`}
      className="flex flex-col gap-2"
    >
      <h2 className="text-h3 text-hf-primary">Add a via-point to the leg to {legName}</h2>
      <p className="text-small text-hf-secondary">
        Pick a node here or click one on the map. The robot passes this point in normal driving. It
        is not a barrier: use a no-go zone to keep a robot out.
      </p>
      <Field label="Search nodes">
        <TextInput value={query} onValueChange={setQuery} placeholder="Node id or name" />
      </Field>
      <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto">
        {shown.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className="text-left text-body text-hf-primary underline-offset-2 hover:underline"
              onClick={() => onPick(n.id)}
            >
              {n.name === null ? "" : `${n.name} `}
              <span className="font-data text-data text-hf-muted">node {n.id}</span>
            </button>
          </li>
        ))}
      </ul>
      <div>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </section>
  );
}
