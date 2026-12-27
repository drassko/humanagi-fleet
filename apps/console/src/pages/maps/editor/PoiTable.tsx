import { Button, DataTable, type Column } from "@humanagi/design-system";
import type { DocPoi, Finding } from "@humanagi/shared/maps/editor";
import { MapPin } from "lucide-react";

export interface PoiTableProps {
  pois: DocPoi[];
  /** Every POI finding of the draft (TP §4). */
  findings: Finding[];
  onSelect: (id: string) => void;
}

/** The POI table, the POI layer's table twin (F-15b TP §5; plan item 13). */
export function PoiTable({ pois, findings, onSelect }: PoiTableProps) {
  const count = (id: string, severity: Finding["severity"]) =>
    findings.filter(
      (f) => f.severity === severity && (f.id === `poi:${id}` || f.id.startsWith(`poi:${id}:`)),
    ).length;
  const columns: Column<DocPoi>[] = [
    { key: "name", header: "Name", cell: (p) => p.name },
    { key: "node", header: "Node", cell: (p) => p.nodeId, mono: true, align: "end", width: "6rem" },
    { key: "steps", header: "Aim steps", cell: (p) => p.aim.length, mono: true, align: "end" },
    {
      key: "findings",
      header: "Findings",
      cell: (p) => {
        const blocks = count(p.id, "blocks");
        const warnings = count(p.id, "warning");
        return blocks + warnings === 0
          ? "None"
          : [
              blocks > 0 ? `${blocks} blocking` : null,
              warnings > 0 ? `${warnings} warning${warnings === 1 ? "" : "s"}` : null,
            ]
              .filter((x) => x !== null)
              .join(", ");
      },
    },
    {
      key: "pick",
      header: "Actions",
      align: "end",
      cell: (p) => (
        <Button size="sm" variant="ghost" onClick={() => onSelect(p.id)}>
          Select POI
        </Button>
      ),
    },
  ];
  return (
    <DataTable
      columns={columns}
      rows={pois}
      getRowId={(p) => p.id}
      empty={{
        icon: MapPin,
        title: "No POIs",
        description: "Add POIs from named nodes, or select a node and use Make POI.",
      }}
    />
  );
}
