import { Checkbox, Field, TextInput } from "@humanagi/design-system";
import { useState } from "react";

export interface PickablePoi {
  id: string;
  name: string;
  nodeId: number;
}

/**
 * The POI picker (F-17a TP §7; plan item 19): the keyboard and list equivalent of
 * picking POIs on the map. Searchable; one check per POI.
 */
export function PoiPicker({
  pois,
  chosen,
  disabled,
  onToggle,
}: {
  pois: readonly PickablePoi[];
  chosen: ReadonlySet<string>;
  disabled: boolean;
  onToggle: (poiId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = pois.filter((p) => q === "" || p.name.toLowerCase().includes(q));
  return (
    <section aria-label="Points of interest" className="flex flex-col gap-2">
      <h2 className="text-h3 text-hf-primary">Points of interest</h2>
      <Field label="Search POIs">
        <TextInput value={query} onValueChange={setQuery} placeholder="Name" />
      </Field>
      {pois.length === 0 ? (
        <p className="text-small text-hf-muted">
          This map version has no POIs. Add them in the map editor.
        </p>
      ) : (
        <ul className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          {shown.map((p) => (
            <li key={p.id} className="flex items-center gap-2 text-body text-hf-primary">
              {disabled ? null : (
                <Checkbox
                  checked={chosen.has(p.id)}
                  onCheckedChange={() => onToggle(p.id)}
                  aria-label={`Stop at ${p.name}`}
                />
              )}
              <span>
                {p.name} <span className="font-data text-data text-hf-muted">node {p.nodeId}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
