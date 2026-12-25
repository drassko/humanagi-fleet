/**
 * The history view's address (F-14b Technical Plan §5, decision F14b-D10):
 * `site`, `mode=history`, `from` and `to` (UTC ISO), `at` (UTC ISO; the
 * period's end by default), `robots` (comma-separated ids), `event`
 * (`<robotId>.<kind>.<ISO>`) and `v=1`. No token: opening it checks access
 * again. A missing period opens the default period without a notice; an
 * invalid value opens the default with one.
 */
import {
  HISTORY_MAX_AGE_MS,
  HISTORY_MAX_ROBOTS,
  HISTORY_MAX_SPAN_MS,
} from "@humanagi/shared/history";

const HOUR_MS = 3_600_000;
/** The default period: 8 hours (Technical Plan §5). */
export const DEFAULT_SPAN_MS = 8 * HOUR_MS;
const FUTURE_SLACK_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HistoryAddress {
  from: number;
  to: number;
  at: number;
  robots: string[];
  event: string | null;
  /** True when a value in the address was invalid and the default was used. */
  fellBack: boolean;
}

/** The start of the current hour in the site's time zone (handles half-hour zones). */
export function hourStart(now: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(now));
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const second = Number(parts.find((p) => p.type === "second")?.value ?? 0);
  return now - (now % 1000) - second * 1000 - minute * 60_000;
}

/** The 8 hours ending at the start of the current hour, site time. */
export function defaultPeriod(now: number, timeZone: string): { from: number; to: number } {
  const to = hourStart(now, timeZone);
  return { from: to - DEFAULT_SPAN_MS, to };
}

/** Whether a period passes the read's checks (Technical Plan §2). */
export function periodValid(from: number, to: number, now: number): boolean {
  return (
    Number.isFinite(from) &&
    Number.isFinite(to) &&
    to > from &&
    to - from <= HISTORY_MAX_SPAN_MS &&
    to <= now + FUTURE_SLACK_MS &&
    from >= now - HISTORY_MAX_AGE_MS
  );
}

const time = (v: unknown): number | null =>
  typeof v === "string" && v !== "" ? Date.parse(v) : null;

export function parseAddress(
  search: Record<string, unknown>,
  now: number,
  timeZone: string,
): HistoryAddress {
  let fellBack = false;
  const from = time(search["from"]);
  const to = time(search["to"]);
  let period = defaultPeriod(now, timeZone);
  if (from !== null || to !== null) {
    if (from !== null && to !== null && periodValid(from, to, now)) period = { from, to };
    else fellBack = true;
  }
  let at = time(search["at"]) ?? period.to;
  if (!Number.isFinite(at) || at < period.from || at > period.to) {
    if (search["at"] !== undefined) fellBack = true;
    at = period.to;
  }
  const raw = typeof search["robots"] === "string" ? search["robots"].split(",") : [];
  const robots = [...new Set(raw.map((r) => r.toLowerCase()).filter((r) => UUID.test(r)))];
  if (robots.length !== raw.filter((r) => r !== "").length || robots.length > HISTORY_MAX_ROBOTS) {
    fellBack = fellBack || raw.length > 0;
  }
  const event =
    typeof search["event"] === "string" && search["event"] !== "" ? search["event"] : null;
  return {
    from: period.from,
    to: period.to,
    at,
    robots: robots.slice(0, HISTORY_MAX_ROBOTS),
    event,
    fellBack,
  };
}

/** The search parameters for a history view. */
export function writeAddress(
  site: string,
  a: { from: number; to: number; at: number; robots: readonly string[]; event: string | null },
): Record<string, string | number> {
  return {
    site,
    mode: "history",
    from: new Date(a.from).toISOString(),
    to: new Date(a.to).toISOString(),
    at: new Date(a.at).toISOString(),
    robots: a.robots.join(","),
    ...(a.event !== null ? { event: a.event } : {}),
    v: 1,
  };
}
