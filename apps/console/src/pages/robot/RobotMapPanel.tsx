/**
 * The robot page's map panel (F-14a Technical Plan §8, plan item 43): the
 * site's current Map with this robot only, its last-hour path, a caption with
 * its position and last seen, the version it was given last (F-15a), and
 * "Open in live map". The map shows the version's zones, docks and notes. When the robot is not on
 * the Map, the panel says why, in the live map list's words. Commands stay in
 * the page's command bar.
 */
import { EmptyState, type RobotStatus } from "@humanagi/design-system";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Map as MapIcon } from "lucide-react";
import { Suspense } from "react";
import { LazyMapView } from "../../map/MapView.lazy";
import { useLiveMap } from "../../map/use-live-map";
import { notOnMap, reasonSentence, seenText, STATUS_TEXT } from "../live-map/words";
import { peopleApi } from "../people-api";

export interface RobotMapPanelProps {
  siteId: string;
  robot: { id: string; name: string; status: RobotStatus; offline: boolean; error: boolean };
  /** Browser time of the robot's last message. */
  lastSeenAt: number | null;
  now: number;
}

export function RobotMapPanel({ siteId, robot, lastSeenAt, now }: RobotMapPanelProps) {
  const live = useLiveMap(siteId, [robot.id], [robot.id]);
  const sites = useQuery({ queryKey: ["sites", "all"], queryFn: () => peopleApi.sites() });
  const timeZone = sites.data?.items.find((s) => s.id === siteId)?.timezone ?? "UTC";

  if (live.maps === undefined) return null;
  if (live.mapId === null) {
    return (
      <EmptyState
        icon={MapIcon}
        title="No map yet"
        description="The live map arrives with the site's map."
      />
    );
  }
  const track = live.tracks.get(robot.id);
  const reason = live.positionsAvailable ? notOnMap(track) : null;
  const latest = track?.latest ?? null;
  const other = latest?.reasonMapId;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex h-72">
        <Suspense fallback={<p className="text-body text-hf-secondary">Loading the map…</p>}>
          <LazyMapView
            label={`Map of ${robot.name}'s site`}
            grid={live.grid}
            graph={live.graph}
            tracks={live.tracks}
            robots={live.positionsAvailable ? [robot] : []}
            selected={null}
            onSelect={() => undefined}
            focus={robot.id}
            overlay={live.overlay}
          />
        </Suspense>
      </div>
      {!live.positionsAvailable ? (
        <p role="status" className="text-small text-hf-secondary">
          {STATUS_TEXT[live.status]}
        </p>
      ) : reason !== null ? (
        <p className="text-small text-hf-secondary">
          {robot.name}:{" "}
          {reasonSentence(reason, other === undefined ? undefined : live.labels.get(other))}
        </p>
      ) : latest !== null && latest.x !== null && latest.y !== null ? (
        <p className="font-data text-data text-hf-secondary">
          x {latest.x.toFixed(2)} m · y {latest.y.toFixed(2)} m ·{" "}
          {seenText(lastSeenAt, now, timeZone)}
        </p>
      ) : null}
      <p className="text-small text-hf-secondary">
        Version given:{" "}
        <span className="font-data text-data text-hf-primary">
          {live.versionGiven.has(robot.id) ? `v${live.versionGiven.get(robot.id)}` : "none yet"}
        </span>
      </p>
      <div className="flex flex-wrap gap-4">
        <Link
          to="/live-map"
          search={{ site: siteId, robot: robot.id }}
          className="text-small text-hf-accent"
        >
          Open in live map
        </Link>
        {/* F-14b: the default period for this robot. */}
        <Link
          to="/live-map"
          search={{ site: siteId, mode: "history", robots: robot.id, v: 1 }}
          className="text-small text-hf-accent"
        >
          Open history
        </Link>
      </div>
    </div>
  );
}
