/**
 * History mode of the live map (F-14b Technical Plan §5; key screen 03,
 * history): a period of up to 12 hours and up to 20 robots, applied as one
 * history read; the Map current at the slider's moment with the robots'
 * simplified paths, stops and named nodes; one timeline per robot; the events
 * table; and an address holding all of it (F14b-D10).
 */
import { Notice } from "@humanagi/design-system";
import { HISTORY_MAX_ROBOTS } from "@humanagi/shared/history";
import { useNavigate } from "@tanstack/react-router";
import { Suspense, useEffect, useMemo, useState } from "react";
import {
  entriesOf,
  mapAt,
  withEvents,
  namedNodes,
  statusOf,
  stopsOn,
  tracksAt,
  withSample,
  type Entry,
} from "../../../map/history-model";
import type { MapRobot } from "../../../map/MapView";
import type { TrackSnapshot } from "../../../map/pose-store";
import { LazyMapView } from "../../../map/MapView.lazy";
import { useHistory, useHistoryAt, type AppliedPeriod } from "../../../map/use-history";
import { useLiveMap } from "../../../map/use-live-map";
import { ApiError } from "../../people-api";
import { EventsTable } from "./EventsTable";
import { parseAddress, writeAddress } from "./history-address";
import { HistoryRobots, type HistoryRobotRow } from "./HistoryRobots";
import { HistoryTimelines } from "./HistoryTimelines";
import { RobotPopover } from "../RobotPopover";
import { NamedNodes } from "./NamedNodes";
import { PeriodPicker, periodOf, type PeriodDraft } from "./PeriodPicker";
import { clockIn, utcToSite } from "./site-time";
import { reasonSentence } from "../words";

export interface HistoryViewProps {
  site: { id: string; name: string; timezone: string };
  /** The site's robots (the fleet read). */
  robots: readonly { id: string; name: string }[];
  search: Record<string, unknown>;
  now: number;
}

export function HistoryView({ site, robots, search, now }: HistoryViewProps) {
  const navigate = useNavigate();
  const tz = site.timezone;
  // The address seeds the view's state when it opens; later changes come from the view itself.
  const address = useMemo(() => parseAddress(search, now, tz), [search, now, tz]);
  const [draft, setDraft] = useState<PeriodDraft>(() => {
    const { date, time } = utcToSite(address.from, tz);
    return { date, time, hours: Math.max(1, Math.round((address.to - address.from) / 3_600_000)) };
  });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(address.robots));
  const [applied, setApplied] = useState<AppliedPeriod | null>(() =>
    address.robots.length > 0
      ? { from: address.from, to: address.to, robots: address.robots }
      : null,
  );
  const [moment, setMoment] = useState(address.at);
  const [committed, setCommitted] = useState<number | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<string | null>(address.event);
  const [focused, setFocused] = useState<string | null>(null);
  const [selectedNode, setSelectedNode] = useState<number | null>(null);
  const [pathsReady, setPathsReady] = useState(false);

  const history = useHistory(site.id, applied);
  // F14b-R4's fallback: events and commands come from a second read, asked for once the first answers.
  const eventsRead = useHistory(site.id, applied, "events", history.data !== undefined);
  const data = useMemo(
    () => withEvents(history.data, eventsRead.data),
    [history.data, eventsRead.data],
  );
  const fromMs = data === undefined ? (applied?.from ?? address.from) : Date.parse(data.from);
  const toMs = data === undefined ? (applied?.to ?? address.to) : Date.parse(data.to);
  const atMap = data === undefined ? null : mapAt(data, moment);
  const live = useLiveMap(site.id, [], [], {
    positions: false,
    versionNumber: atMap?.versionNumber ?? null,
  });
  const drawnMapId = atMap?.mapId ?? live.mapId;

  const at = useHistoryAt(site.id, committed, applied?.robots ?? []);
  const pathTracks: TrackSnapshot = useMemo(
    () =>
      data === undefined || drawnMapId === null
        ? (new Map() as TrackSnapshot)
        : tracksAt(data, moment, drawnMapId),
    [data, moment, drawnMapId],
  );
  // After the slider's release, each marker moves to the moment read's sample (Technical Plan §5).
  const tracks: TrackSnapshot = useMemo(
    () =>
      drawnMapId !== null && committed !== null && committed === moment
        ? withSample(pathTracks, at.data, drawnMapId)
        : pathTracks,
    [pathTracks, at.data, drawnMapId, committed, moment],
  );
  const stops = useMemo(
    () => (data === undefined || drawnMapId === null ? [] : stopsOn(data, drawnMapId)),
    [data, drawnMapId],
  );
  const entries: Entry[] = useMemo(() => (data === undefined ? [] : entriesOf(data)), [data]);
  const nodes = useMemo(() => namedNodes(live.graph), [live.graph]);
  useEffect(() => setPathsReady(false), [data]);

  const names = useMemo(() => new Map(robots.map((r) => [r.id, r.name])), [robots]);
  const shownRobots = (data?.robots ?? []).map((r) => ({
    id: r.robotId,
    name: names.get(r.robotId) ?? r.robotId.slice(0, 8),
  }));
  const omitted =
    applied === null || data === undefined
      ? 0
      : applied.robots.filter((id) => !data.robots.some((r) => r.robotId === id)).length;
  const clock = clockIn(tz);

  // Markers at the moment: the state span then gives the status (unknown or other site: no marker).
  const mapRobots: MapRobot[] = (data?.robots ?? []).flatMap((r) => {
    const span = r.states.find(
      (s) =>
        Date.parse(data?.from ?? "") + s.from * 1000 <= moment &&
        moment < Date.parse(data?.from ?? "") + s.to * 1000,
    );
    const status = span === undefined ? null : statusOf(span);
    if (status === null) return [];
    return [
      {
        id: r.robotId,
        name: names.get(r.robotId) ?? "",
        status,
        offline: status === "offline",
        error: status === "error",
      },
    ];
  });

  const placeOf = (id: string): string => {
    const sample = at.data?.robots.find((r) => r.robotId === id);
    if (committed !== null && sample !== undefined) {
      if (sample.at === null) return "No position recorded before this moment";
      if ((sample.ageSeconds ?? 0) > 30)
        return `No position recorded since ${clock(Date.parse(sample.at))}`;
      return `position ${Math.round(sample.ageSeconds ?? 0)} s before`;
    }
    const track = tracks.get(id);
    if (track === undefined) return "";
    if (track.latest === null) {
      const gap = entries.find(
        (e) => e.robotId === id && e.kind === "gap" && e.at <= moment && (e.to ?? e.at) >= moment,
      );
      return gap !== undefined
        ? `${gap.word} ${clock(gap.at)}–${clock(gap.to ?? gap.at)}`
        : "No position recorded";
    }
    if (!track.latest.onMap)
      return `Not on this map: ${reasonSentence(track.latest.reason ?? "no_position_at_site", live.labels.get(atMap?.mapId ?? ""))}`;
    return track.latest.basis === "assumed"
      ? "On this map (assumed: the robot does not report its map)"
      : "On this map";
  };

  // The selected robot's popover: its place at the moment, with the moment read's age (CUJ 2).
  const focusedRobot = mapRobots.find((r) => r.id === focused);
  const focusedLatest = focused === null ? null : (tracks.get(focused)?.latest ?? null);
  const popover =
    focusedRobot !== undefined && focusedLatest !== null && focusedLatest.onMap ? (
      <RobotPopover
        robotId={focusedRobot.id}
        name={focusedRobot.name}
        status={focusedRobot.status}
        latest={focusedLatest}
        place={live.placeText(focusedLatest)}
        lastSeenAt={focusedLatest.at}
        now={moment}
        timeZone={tz}
        seen={{ term: "At the moment", value: placeOf(focusedRobot.id) }}
      />
    ) : undefined;

  const rows: HistoryRobotRow[] = robots.map((r) => ({
    id: r.id,
    name: r.name,
    place: chosen.has(r.id) ? placeOf(r.id) : "",
  }));

  const go = (next: { at?: number; event?: string | null; period?: AppliedPeriod | null }) => {
    const period = next.period ?? applied;
    if (period === null) return;
    void navigate({
      to: "/live-map",
      search: writeAddress(site.id, {
        from: period.from,
        to: period.to,
        at: next.at ?? moment,
        robots: period.robots,
        event: next.event === undefined ? selectedEvent : next.event,
      }),
      replace: true,
    });
  };

  const apply = () => {
    const period = periodOf(draft, now, tz);
    if (period === null) return;
    const next = { ...period, robots: [...chosen].slice(0, HISTORY_MAX_ROBOTS) };
    setApplied(next);
    setMoment(next.to);
    setCommitted(null);
    setSelectedEvent(null);
    go({ period: next, at: next.to, event: null });
  };
  const commit = (ms: number) => {
    setCommitted(ms);
    go({ at: ms });
  };
  const selectEntry = (key: string, ms: number) => {
    setSelectedEvent(key);
    setMoment(ms);
    setCommitted(ms);
    go({ at: ms, event: `${key}` });
  };

  const disabledReason =
    chosen.size === 0
      ? "Choose at least one robot"
      : periodOf(draft, now, tz) === null
        ? "Choose a date and start time before now"
        : undefined;
  const routeMissing = history.error instanceof ApiError && history.error.type === "not-found";

  return (
    <div className="flex flex-col gap-6">
      <PeriodPicker
        draft={draft}
        onDraftChange={setDraft}
        onApply={apply}
        now={now}
        timeZone={tz}
        {...(disabledReason !== undefined ? { disabledReason } : {})}
      />
      {address.fellBack ? (
        <Notice tone="info" title="Address not usable as given">
          Part of the address was not valid, so the default period is shown.
        </Notice>
      ) : null}
      {omitted > 0 ? (
        <Notice
          tone="info"
          title={`${omitted} robot${omitted === 1 ? "" : "s"} in the address ${omitted === 1 ? "is" : "are"} not shown`}
        >
          A robot is shown only if it is at this site now or was here before.
        </Notice>
      ) : null}
      {routeMissing ? (
        <Notice tone="info" title="History needs a newer platform version">
          This server cannot read position history yet.
        </Notice>
      ) : history.isError ? (
        <Notice tone="error" title="History not loaded">
          Try again, or choose a shorter period.
        </Notice>
      ) : null}
      {drawnMapId !== null ? (
        <div className="flex h-[32rem] min-h-80" data-paths-ready={pathsReady ? "true" : undefined}>
          <Suspense fallback={<p className="text-body text-hf-secondary">Loading the map…</p>}>
            <LazyMapView
              label={`History of ${site.name}${applied !== null ? ` at ${clock(moment)}` : ""}`}
              grid={live.grid}
              graph={live.graph}
              tracks={tracks}
              robots={mapRobots}
              selected={focused}
              onSelect={setFocused}
              stops={stops}
              nodes={nodes}
              selectedNode={selectedNode}
              onNodeSelect={setSelectedNode}
              onPathsReady={() => setPathsReady(data !== undefined)}
              {...(popover !== undefined ? { popover } : {})}
            />
          </Suspense>
        </div>
      ) : null}
      {live.versionLoading ? (
        <p role="status" className="text-small text-hf-secondary">
          Loading map…
        </p>
      ) : null}
      {history.isFetching ? (
        <p role="status" className="text-small text-hf-secondary">
          Loading the period…
        </p>
      ) : eventsRead.isFetching ? (
        <p role="status" className="text-small text-hf-secondary">
          Loading events and commands…
        </p>
      ) : null}
      {eventsRead.isError && !routeMissing ? (
        <Notice tone="error" title="Events and commands not loaded">
          Paths, stops and state are shown. Apply the period again to retry.
        </Notice>
      ) : null}
      {data !== undefined ? (
        <HistoryTimelines
          from={fromMs}
          to={toMs}
          bucketSeconds={data.bucketSeconds}
          robots={shownRobots}
          entries={entries}
          moment={moment}
          onMomentChange={setMoment}
          onMomentCommit={commit}
          onSelectEntry={selectEntry}
          timeZone={tz}
          ready={!history.isFetching}
        />
      ) : null}
      <HistoryRobots
        robots={rows}
        selected={chosen}
        onToggle={(id, on) =>
          setChosen((c) => {
            const next = new Set(c);
            if (on && next.size < HISTORY_MAX_ROBOTS) next.add(id);
            else next.delete(id);
            return next;
          })
        }
        focused={focused}
        onFocus={setFocused}
      />
      {data !== undefined ? (
        <EventsTable entries={entries} robots={shownRobots} onGoTo={selectEntry} timeZone={tz} />
      ) : null}
      {nodes.length > 0 ? (
        <NamedNodes nodes={nodes} selected={selectedNode} onSelect={setSelectedNode} />
      ) : null}
    </div>
  );
}
