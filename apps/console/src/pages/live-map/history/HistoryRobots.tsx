/**
 * The history view's robot list (F-14b Technical Plan §5): "Show in history"
 * for up to 20 robots, and each robot's place at the moment ("position 4 s
 * before", a gap, or why it is not on this Map). The table equivalent of the
 * markers at the moment.
 */
import { Checkbox, DataTable } from "@humanagi/design-system";
import { HISTORY_MAX_ROBOTS } from "@humanagi/shared/history";
import { Bot } from "lucide-react";

export interface HistoryRobotRow {
  id: string;
  name: string;
  /** "position 4 s before", "No position recorded 10:42–10:49", "Not on this map: …", or "". */
  place: string;
}

export interface HistoryRobotsProps {
  robots: readonly HistoryRobotRow[];
  selected: ReadonlySet<string>;
  onToggle: (robotId: string, on: boolean) => void;
  focused: string | null;
  onFocus: (robotId: string | null) => void;
}

export function HistoryRobots({
  robots,
  selected,
  onToggle,
  focused,
  onFocus,
}: HistoryRobotsProps) {
  const full = selected.size >= HISTORY_MAX_ROBOTS;
  return (
    <section aria-labelledby="history-robots" className="flex flex-col gap-2">
      <h2 id="history-robots" className="text-h2 text-hf-primary">
        Robots in history
      </h2>
      {full ? (
        <p className="text-small text-hf-secondary">
          At most {HISTORY_MAX_ROBOTS} robots: clear one to add another.
        </p>
      ) : null}
      <DataTable
        columns={[
          {
            key: "show",
            header: "Show in history",
            width: "9rem",
            cell: (r: HistoryRobotRow) =>
              !selected.has(r.id) && full ? (
                <span className="text-small text-hf-muted">At most 20 robots</span>
              ) : (
                <Checkbox
                  checked={selected.has(r.id)}
                  onCheckedChange={(on) => onToggle(r.id, on)}
                  aria-label={`Show ${r.name} in history`}
                />
              ),
          },
          {
            key: "name",
            header: "Robot",
            cell: (r: HistoryRobotRow) => (
              <button
                type="button"
                aria-pressed={r.id === focused}
                onClick={() => onFocus(r.id === focused ? null : r.id)}
                className="cursor-pointer text-left text-hf-accent underline-offset-2 hover:underline"
              >
                {r.name}
              </button>
            ),
          },
          { key: "place", header: "At the moment", cell: (r: HistoryRobotRow) => r.place },
        ]}
        rows={[...robots]}
        getRowId={(r) => r.id}
        empty={{
          icon: Bot,
          title: "No robots at this site",
          description: "Robots registered at the site appear here.",
        }}
      />
    </section>
  );
}
