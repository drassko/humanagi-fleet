/**
 * Which Map a position belongs to (F-14a Technical Plan §6, F14a-R1). One
 * function for the api (stored positions) and the console (live positions).
 * Browser-safe: it imports nothing.
 *
 * 1. Reported: a position whose `mapVersion` is above 0 belongs to the Map
 *    that owns that version number at the site (`basis: "reported"`).
 * 2. Assumed: a position with `mapVersion` 0 (the robot does not report its
 *    map; every robot before F-38) belongs to the version current at the
 *    position's time: the period with the latest `currentFrom` at or before
 *    it (`basis: "assumed"`).
 * Otherwise a reason: a reported number the site does not have, or a time
 * before the site's first period.
 */

/** One row of `app.site_map_periods`: from `currentFrom` on, version `number` of Map `mapId` is current. */
export interface MapPeriod {
  number: number;
  mapId: string;
  /** Milliseconds since the Unix epoch. */
  currentFrom: number;
}

export interface MapPosition {
  /** The site's version number the robot reports; 0 when it reports none. */
  mapVersion: number;
  /** When the robot took the position, in milliseconds since the Unix epoch. */
  at: number;
}

export type MapReason = "unknown_version" | "before_first_map";

export type MapOfPosition =
  { mapId: string; version: number; basis: "reported" | "assumed" } | { reason: MapReason };

export function mapOfPosition(periods: readonly MapPeriod[], position: MapPosition): MapOfPosition {
  if (position.mapVersion > 0) {
    const owner = periods.find((p) => p.number === position.mapVersion);
    return owner === undefined
      ? { reason: "unknown_version" }
      : { mapId: owner.mapId, version: owner.number, basis: "reported" };
  }
  let current: MapPeriod | undefined;
  for (const p of periods) {
    if (p.currentFrom > position.at) continue;
    if (
      current === undefined ||
      p.currentFrom > current.currentFrom ||
      (p.currentFrom === current.currentFrom && p.number > current.number)
    ) {
      current = p;
    }
  }
  return current === undefined
    ? { reason: "before_first_map" }
    : { mapId: current.mapId, version: current.number, basis: "assumed" };
}
