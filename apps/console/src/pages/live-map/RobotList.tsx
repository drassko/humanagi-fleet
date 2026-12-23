/**
 * "Robots on this map", the live map's table equivalent (F-14a Technical Plan
 * §8; CLAUDE.md §20.7): name, status, battery, localization confidence, last
 * seen, and "Show on map". Selecting a row's name selects its marker, and the
 * reverse. Robots that cannot be drawn are listed apart, each with the reason
 * the api gave, in words. Sorted as the fleet grid: Error, Offline, then name.
 */
import { Checkbox, DataTable, StatusChip, type RobotStatus } from "@humanagi/design-system";
import { Bot } from "lucide-react";
import type { Track } from "../../map/pose-store";
import { confidenceText, notOnMap, reasonSentence, seenText } from "./words";

export interface ListRobot {
  id: string;
  name: string;
  status: RobotStatus;
  batteryPercent: number | null;
  /** Browser time of the robot's last message, from the fleet read. */
  lastSeenAt: number | null;
  track: Track | undefined;
}

const RANK: Partial<Record<RobotStatus, number>> = { error: 0, offline: 1 };
export function sortRobots<T extends { status: RobotStatus; name: string }>(
  robots: readonly T[],
): T[] {
  return [...robots].sort(
    (a, b) => (RANK[a.status] ?? 2) - (RANK[b.status] ?? 2) || a.name.localeCompare(b.name),
  );
}

export interface RobotListProps {
  robots: readonly ListRobot[];
  /** Robots unchecked in "Show on map". */
  hidden: ReadonlySet<string>;
  onShow: (robotId: string, shown: boolean) => void;
  selected: string | null;
  onSelect: (robotId: string | null) => void;
  /** False with an api older than F-14a: no positions, so no "Not on this map" group. */
  positionsAvailable: boolean;
  /** "Map 1", … for the replaced-Map sentence. */
  labels: ReadonlyMap<string, string>;
  now: number;
  timeZone: string;
}

export function RobotList(props: RobotListProps) {
  const { robots, hidden, onShow, selected, onSelect, positionsAvailable, labels, now, timeZone } =
    props;
  const sorted = sortRobots(robots);
  const onMap = positionsAvailable ? sorted.filter((r) => notOnMap(r.track) === null) : sorted;
  const away = positionsAvailable ? sorted.filter((r) => notOnMap(r.track) !== null) : [];

  const name = (r: ListRobot) => (
    <button
      type="button"
      aria-pressed={r.id === selected}
      onClick={() => onSelect(r.id === selected ? null : r.id)}
      className="cursor-pointer text-left text-hf-accent underline-offset-2 hover:underline"
    >
      {r.name}
    </button>
  );
  const status = (r: ListRobot) => (
    <StatusChip
      status={r.status}
      {...(r.status === "offline" && r.lastSeenAt !== null
        ? { lastSeen: new Date(r.lastSeenAt) }
        : {})}
    />
  );
  const battery = (r: ListRobot) => (r.batteryPercent === null ? "—" : `${r.batteryPercent} %`);

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-2" aria-labelledby="on-this-map">
        <h2 id="on-this-map" className="text-h2">
          Robots on this map
        </h2>
        <DataTable
          rows={onMap}
          getRowId={(r) => r.id}
          empty={{ icon: Bot, title: "No robots at this site" }}
          columns={[
            {
              key: "show",
              header: "Show",
              width: "4rem",
              cell: (r) => (
                <Checkbox
                  checked={!hidden.has(r.id)}
                  onCheckedChange={(shown) => onShow(r.id, shown)}
                  aria-label={`Show ${r.name} on map`}
                />
              ),
            },
            { key: "name", header: "Robot", cell: name },
            { key: "status", header: "Status", cell: status },
            { key: "battery", header: "Battery", cell: battery, align: "end", mono: true },
            {
              key: "confidence",
              header: "Localization",
              cell: (r) => confidenceText(r.track?.latest?.confidence),
              align: "end",
              mono: true,
            },
            {
              key: "seen",
              header: "Last seen",
              cell: (r) => seenText(r.lastSeenAt, now, timeZone),
              align: "end",
              mono: true,
            },
          ]}
        />
      </section>
      {away.length > 0 ? (
        <section className="flex flex-col gap-2" aria-labelledby="not-on-this-map">
          <h2 id="not-on-this-map" className="text-h2">
            Not on this map
          </h2>
          <DataTable
            rows={away}
            getRowId={(r) => r.id}
            empty={{ icon: Bot, title: "Every robot is on this map" }}
            columns={[
              { key: "name", header: "Robot", cell: (r) => r.name },
              { key: "status", header: "Status", cell: status },
              {
                key: "why",
                header: "Why it is not drawn",
                cell: (r) => {
                  const reason = notOnMap(r.track) ?? "no_position_at_site";
                  const other = r.track?.latest?.reasonMapId;
                  return reasonSentence(
                    reason,
                    other === undefined ? undefined : labels.get(other),
                  );
                },
              },
              {
                key: "seen",
                header: "Last seen",
                cell: (r) => seenText(r.lastSeenAt, now, timeZone),
                align: "end",
                mono: true,
              },
            ]}
          />
        </section>
      ) : null}
    </div>
  );
}
