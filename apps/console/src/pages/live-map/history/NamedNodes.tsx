/**
 * The route graph's named nodes (F-14b Technical Plan §5; CLAUDE.md §20.7:
 * every map layer has a table twin). "Show" selects the node, labelling it on
 * the map.
 */
import { Button, DataTable } from "@humanagi/design-system";
import { MapPin } from "lucide-react";

export interface NamedNodesProps {
  nodes: readonly { id: number; name: string }[];
  selected: number | null;
  onSelect: (id: number | null) => void;
}

export function NamedNodes({ nodes, selected, onSelect }: NamedNodesProps) {
  return (
    <section aria-labelledby="named-nodes" className="flex flex-col gap-2">
      <h2 id="named-nodes" className="text-h2 text-hf-primary">
        Named nodes
      </h2>
      <p className="text-small text-hf-secondary">
        Names come from the robot&apos;s map; some repeat, so they are not confirmed as unique.
      </p>
      <DataTable
        columns={[
          { key: "name", header: "Name", cell: (n: { id: number; name: string }) => n.name },
          {
            key: "id",
            header: "Node",
            mono: true,
            align: "end",
            cell: (n: { id: number; name: string }) => String(n.id),
          },
          {
            key: "show",
            header: "On the map",
            cell: (n: { id: number; name: string }) => (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onSelect(selected === n.id ? null : n.id)}
              >
                {selected === n.id ? "Hide label" : "Show"}
              </Button>
            ),
          },
        ]}
        rows={[...nodes]}
        getRowId={(n) => String(n.id)}
        empty={{
          icon: MapPin,
          title: "No named nodes",
          description: "The robot's graph names none of its nodes.",
        }}
      />
    </section>
  );
}
