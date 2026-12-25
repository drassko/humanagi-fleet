/**
 * Site time for the history view (F-14b Technical Plan §5; CLAUDE.md §5.3):
 * times are shown in the site's time zone, 24-hour, and a picked date and
 * time are read in that zone.
 */

/** "10:42" in the site's time zone. */
export function clockIn(timeZone: string): (ms: number) => string {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return (ms) => f.format(new Date(ms));
}

/** "25 Dec 10:42:07" in the site's time zone, for the events table. */
export function stampIn(timeZone: string): (ms: number) => string {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return (ms) => f.format(new Date(ms));
}

/** The site's wall-clock parts at `ms`. */
function wall(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    y: n("year"),
    mo: n("month"),
    d: n("day"),
    h: n("hour"),
    mi: n("minute"),
    s: n("second"),
  };
}

/** The site's UTC offset at `ms`, in milliseconds. */
function offsetAt(ms: number, timeZone: string): number {
  const w = wall(ms, timeZone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - (ms - (ms % 1000));
}

/** A site-local date ("2026-12-25") and time ("06:00") to UTC milliseconds; null when not valid. */
export function siteToUtc(date: string, time: string, timeZone: string): number | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (dm === null || tm === null) return null;
  const guess = Date.UTC(
    Number(dm[1]),
    Number(dm[2]) - 1,
    Number(dm[3]),
    Number(tm[1]),
    Number(tm[2]),
  );
  // Twice, so a time near a daylight-saving change lands on the right side.
  const first = guess - offsetAt(guess, timeZone);
  return guess - offsetAt(first, timeZone);
}

/** The site-local date ("2026-12-25") and time ("06:00") of UTC milliseconds. */
export function utcToSite(ms: number, timeZone: string): { date: string; time: string } {
  const w = wall(ms, timeZone);
  const p = (v: number) => String(v).padStart(2, "0");
  return { date: `${w.y}-${p(w.mo)}-${p(w.d)}`, time: `${p(w.h)}:${p(w.mi)}` };
}

/** A typed "10:42" within the period, read in the site's time zone on the period's days. */
export function parseClock(
  text: string,
  from: number,
  to: number,
  timeZone: string,
): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (m === null) return null;
  // Try the period's first and last day: a 12-hour period spans at most two dates.
  for (const day of [utcToSite(from, timeZone).date, utcToSite(to, timeZone).date]) {
    const ms = siteToUtc(day, `${m[1]}:${m[2]}`, timeZone);
    if (ms !== null && ms >= from && ms <= to) return ms;
  }
  return null;
}
