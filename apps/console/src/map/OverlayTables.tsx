/**
 * The table twin of the map's zones, docks and notes (F-15a design Technical
 * Plan §13; CLAUDE.md §20.7: every map layer has a table twin). Zone kinds are
 * words with their swatch; no reserved colour stands alone.
 */
import { DataTable, MapZoneSwatch, Tabs, type Column } from "@humanagi/design-system";
import type { DocNote, DocZone } from "@humanagi/shared/maps/editor";
import { BatteryCharging, Map as MapIcon, StickyNote } from "lucide-react";
import { useState } from "react";
import type { MapOverlay } from "./MapView";

const KIND_WORD: Record<DocZone["kind"], string> = {
  no_go: "No-go zone",
  speed: "Speed zone",
  wall: "Wall",
};

export function OverlayTables({ overlay }: { overlay: MapOverlay }) {
  const [tab, setTab] = useState("zones");
  const zoneColumns: Column<DocZone>[] = [
    {
      key: "kind",
      header: "Kind",
      cell: (z) => (
        <span className="flex items-center gap-2">
          <MapZoneSwatch kind={z.kind} />
          {KIND_WORD[z.kind]}
        </span>
      ),
    },
    { key: "name", header: "Name", cell: (z) => z.name ?? "—" },
    {
      key: "limit",
      header: "Limit",
      align: "end",
      mono: true,
      cell: (z) => (z.speedLimitMps === null ? "—" : `${z.speedLimitMps} m/s`),
    },
  ];
  const dockColumns: Column<MapOverlay["docks"][number]>[] = [
    { key: "id", header: "Node", align: "end", mono: true, cell: (n) => String(n.id) },
    {
      key: "at",
      header: "Position · m",
      align: "end",
      mono: true,
      cell: (n) => `${n.x.toFixed(2)}, ${n.y.toFixed(2)}`,
    },
  ];
  const noteColumns: Column<DocNote>[] = [
    { key: "text", header: "Note", cell: (n) => n.text },
    {
      key: "at",
      header: "Position · m",
      align: "end",
      mono: true,
      cell: (n) => `${n.x.toFixed(2)}, ${n.y.toFixed(2)}`,
    },
  ];
  return (
    <section aria-label="Map layers" className="flex flex-col gap-2">
      <Tabs
        items={[
          { id: "zones", label: "Zones", count: overlay.zones.length },
          { id: "docks", label: "Docks", count: overlay.docks.length },
          { id: "notes", label: "Notes", count: overlay.notes.length },
        ]}
        value={tab}
        onValueChange={setTab}
      />
      {tab === "zones" ? (
        <DataTable
          columns={zoneColumns}
          rows={[...overlay.zones]}
          getRowId={(z) => z.id}
          empty={{ icon: MapIcon, title: "No zones on this version" }}
        />
      ) : tab === "docks" ? (
        <DataTable
          columns={dockColumns}
          rows={[...overlay.docks]}
          getRowId={(n) => String(n.id)}
          empty={{ icon: BatteryCharging, title: "No docks on this version" }}
        />
      ) : (
        <DataTable
          columns={noteColumns}
          rows={[...overlay.notes]}
          getRowId={(n) => n.id}
          empty={{ icon: StickyNote, title: "No notes on this version" }}
        />
      )}
    </section>
  );
}
