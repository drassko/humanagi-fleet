/**
 * The history view's slider and timelines (F-14b Technical Plan §5): one
 * StatusTimeline per robot, the TimeSlider over the period, and "Previous
 * entry" / "Next entry" jumps.
 */
import { Button, StatusTimeline, TimeSlider, type TimelineEntry } from "@humanagi/design-system";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo } from "react";
import { ticksOf, timelineOf, type Entry } from "../../../map/history-model";
import { clockIn, parseClock } from "./site-time";

export interface HistoryTimelinesProps {
  from: number;
  to: number;
  bucketSeconds: number;
  robots: readonly { id: string; name: string }[];
  entries: readonly Entry[];
  moment: number;
  onMomentChange: (ms: number) => void;
  onMomentCommit: (ms: number) => void;
  onSelectEntry: (key: string, at: number) => void;
  timeZone: string;
  ready: boolean;
}

export function HistoryTimelines(props: HistoryTimelinesProps) {
  const {
    from,
    to,
    bucketSeconds,
    robots,
    entries,
    moment,
    onMomentChange,
    onMomentCommit,
    onSelectEntry,
    timeZone,
    ready,
  } = props;
  const clock = useMemo(() => clockIn(timeZone), [timeZone]);
  const ticks = useMemo(() => ticksOf(from, to, timeZone), [from, to, timeZone]);
  const jump = (dir: 1 | -1) => {
    const times = [...new Set(entries.map((e) => e.at))].sort((a, b) => a - b);
    const next =
      dir === 1 ? times.find((t) => t > moment) : [...times].reverse().find((t) => t < moment);
    if (next !== undefined) {
      onMomentChange(next);
      onMomentCommit(next);
    }
  };
  const select = (entry: TimelineEntry) => {
    const key = entry.kind === "span" ? entry.span.id : entry.mark.id;
    const at = entry.kind === "span" ? entry.span.from : entry.mark.at;
    onSelectEntry(key, at);
  };
  return (
    <section aria-labelledby="history-timelines" className="flex flex-col gap-4">
      <h2 id="history-timelines" className="text-h2 text-hf-primary">
        Timelines
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          icon={ChevronLeft}
          aria-label="Previous entry"
          onClick={() => jump(-1)}
        />
        <div className="min-w-64 flex-1">
          <TimeSlider
            label="Moment"
            from={from}
            to={to}
            value={moment}
            onValueChange={onMomentChange}
            onValueCommit={onMomentCommit}
            step={bucketSeconds * 1000}
            formatTime={clock}
            parseTime={(text) => parseClock(text, from, to, timeZone)}
          />
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon={ChevronRight}
          aria-label="Next entry"
          onClick={() => jump(1)}
        />
      </div>
      {robots.map((r) => {
        const { lanes, marks } = timelineOf(entries, r.id, clock);
        return (
          <div key={r.id} className="flex flex-col gap-1">
            <h3 className="text-h3 text-hf-primary">{r.name}</h3>
            <StatusTimeline
              label={`${r.name} timeline`}
              from={from}
              to={to}
              lanes={lanes}
              marks={marks}
              ticks={ticks}
              moment={moment}
              onSelect={select}
              ready={ready}
            />
          </div>
        );
      })}
    </section>
  );
}
