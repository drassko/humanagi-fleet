/**
 * The history events table (F-14b Technical Plan §5, decision F14b-R6): every
 * timeline entry as a row, with robot and kind filters, 500 rows a page, and
 * "Go to" moving the slider there. The map's table equivalent.
 */
import { Button, DataTable, Field, Icon, Select } from "@humanagi/design-system";
import { History as HistoryIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { Entry, EntryKind } from "../../../map/history-model";
import { stampIn } from "./site-time";

/** Rows per page (F14b-R6). */
export const EVENTS_PAGE = 500;

const KINDS: { value: EntryKind | "all"; label: string }[] = [
  { value: "all", label: "All kinds" },
  { value: "event", label: "Events" },
  { value: "state", label: "States" },
  { value: "stop", label: "Stops" },
  { value: "gap", label: "Gaps" },
  { value: "command", label: "Commands" },
  { value: "remap", label: "Re-maps" },
];

const duration = (e: Entry): string => {
  if (e.to === null || (e.kind !== "stop" && e.kind !== "gap")) return "";
  const s = Math.round((e.to - e.at) / 1000);
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
};

export interface EventsTableProps {
  entries: readonly Entry[];
  robots: readonly { id: string; name: string }[];
  onGoTo: (key: string, at: number) => void;
  timeZone: string;
}

export function EventsTable({ entries, robots, onGoTo, timeZone }: EventsTableProps) {
  const [robot, setRobot] = useState("all");
  const [kind, setKind] = useState<EntryKind | "all">("all");
  const [page, setPage] = useState(0);
  const stamp = useMemo(() => stampIn(timeZone), [timeZone]);
  const names = useMemo(() => new Map(robots.map((r) => [r.id, r.name])), [robots]);
  const rows = entries.filter(
    (e) =>
      (robot === "all" || e.robotId === robot || e.robotId === null) &&
      (kind === "all" || e.kind === kind),
  );
  const pages = Math.max(1, Math.ceil(rows.length / EVENTS_PAGE));
  const current = Math.min(page, pages - 1);
  const shown = rows.slice(current * EVENTS_PAGE, (current + 1) * EVENTS_PAGE);
  return (
    <section aria-labelledby="history-events" className="flex flex-col gap-2">
      <h2 id="history-events" className="text-h2 text-hf-primary">
        Events
      </h2>
      <div className="flex flex-wrap gap-4">
        <div className="w-56">
          <Field label="Robot">
            <Select
              options={[
                { value: "all", label: "All robots" },
                ...robots.map((r) => ({ value: r.id, label: r.name })),
              ]}
              value={robot}
              onValueChange={(v) => {
                setRobot(v);
                setPage(0);
              }}
            />
          </Field>
        </div>
        <div className="w-44">
          <Field label="Kind">
            <Select
              options={KINDS}
              value={kind}
              onValueChange={(v) => {
                setKind(v as EntryKind | "all");
                setPage(0);
              }}
            />
          </Field>
        </div>
      </div>
      <DataTable
        columns={[
          {
            key: "time",
            header: "Time",
            mono: true,
            align: "end",
            width: "10rem",
            cell: (e: Entry) => stamp(e.at),
          },
          {
            key: "robot",
            header: "Robot",
            cell: (e: Entry) => (e.robotId === null ? "Site" : (names.get(e.robotId) ?? "")),
          },
          {
            key: "kind",
            header: "Kind",
            cell: (e: Entry) => (
              <span className="inline-flex items-center gap-1">
                {e.icon !== null ? <Icon icon={e.icon} /> : null}
                {e.word}
              </span>
            ),
          },
          { key: "duration", header: "Duration", mono: true, align: "end", cell: duration },
          { key: "node", header: "Node", cell: (e: Entry) => e.node ?? "" },
          { key: "detail", header: "Detail", cell: (e: Entry) => e.detail },
          {
            key: "go",
            header: "Go to",
            cell: (e: Entry) => (
              <Button variant="ghost" size="sm" onClick={() => onGoTo(e.key, e.at)}>
                Go to
              </Button>
            ),
          },
        ]}
        rows={shown}
        getRowId={(e) => e.key}
        empty={{
          icon: HistoryIcon,
          title: "Nothing recorded",
          description: "No entries match the filters in this period.",
        }}
        {...(pages > 1
          ? {
              pagination: {
                hasPrevious: current > 0,
                hasNext: current < pages - 1,
                onPrevious: () => setPage(current - 1),
                onNext: () => setPage(current + 1),
              },
            }
          : {})}
      />
    </section>
  );
}
