// Synthetic ids and times (CLAUDE.md §5.2).
import { describe, expect, it } from "vitest";
import {
  defaultPeriod,
  hourStart,
  parseAddress,
  periodValid,
  writeAddress,
} from "./history-address";
import { parseClock, siteToUtc, utcToSite } from "./site-time";

const NOW = Date.UTC(2026, 11, 25, 10, 37, 12);
const R1 = "7b000000-0000-4000-8000-000000000001";
const R2 = "7b000000-0000-4000-8000-000000000002";

describe("history-address", () => {
  it("defaults to the 8 hours ending at the start of the current hour, site time", () => {
    expect(defaultPeriod(NOW, "UTC")).toEqual({
      from: Date.UTC(2026, 11, 25, 2),
      to: Date.UTC(2026, 11, 25, 10),
    });
    // A half-hour zone: Asia/Kolkata is UTC+05:30, so its hour starts at :30 UTC.
    expect(hourStart(NOW, "Asia/Kolkata")).toBe(Date.UTC(2026, 11, 25, 10, 30));
  });

  it("opens the default period without a notice when the address names none", () => {
    const a = parseAddress({ site: "s", mode: "history" }, NOW, "UTC");
    expect(a).toMatchObject({
      ...defaultPeriod(NOW, "UTC"),
      at: Date.UTC(2026, 11, 25, 10),
      robots: [],
      fellBack: false,
    });
  });

  it("reads a valid address, and falls back with a notice on an invalid one", () => {
    const from = Date.UTC(2026, 11, 25, 6);
    const to = Date.UTC(2026, 11, 25, 8);
    const ok = parseAddress(
      {
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        at: new Date(from + 60_000).toISOString(),
        robots: `${R1},${R2.toUpperCase()}`,
        event: "x.stop.y",
      },
      NOW,
      "UTC",
    );
    expect(ok).toMatchObject({
      from,
      to,
      at: from + 60_000,
      robots: [R1, R2],
      event: "x.stop.y",
      fellBack: false,
    });
    const long = parseAddress(
      { from: new Date(from - 13 * 3_600_000).toISOString(), to: new Date(to).toISOString() },
      NOW,
      "UTC",
    );
    expect(long.fellBack).toBe(true);
    const badRobot = parseAddress({ robots: `${R1},nope` }, NOW, "UTC");
    expect(badRobot).toMatchObject({ robots: [R1], fellBack: true });
  });

  it("checks a period as the api does", () => {
    expect(periodValid(NOW - 3_600_000, NOW, NOW)).toBe(true);
    expect(periodValid(NOW - 13 * 3_600_000, NOW, NOW)).toBe(false);
    expect(periodValid(NOW, NOW + 3_600_000, NOW)).toBe(false);
    expect(periodValid(NOW - 91 * 86_400_000, NOW - 91 * 86_400_000 + 1000, NOW)).toBe(false);
  });

  it("writes an address that reads back the same", () => {
    const a = { from: NOW - 3_600_000, to: NOW, at: NOW - 60_000, robots: [R1], event: null };
    const back = parseAddress(writeAddress("site-1", a), NOW, "UTC");
    expect(back).toMatchObject({ ...a, fellBack: false });
  });

  it("reads a site-local date and time in the site's zone, across daylight saving", () => {
    expect(siteToUtc("2026-12-25", "06:00", "Europe/Berlin")).toBe(Date.UTC(2026, 11, 25, 5));
    expect(siteToUtc("2026-07-01", "06:00", "Europe/Berlin")).toBe(Date.UTC(2026, 6, 1, 4));
    expect(utcToSite(Date.UTC(2026, 11, 25, 5), "Europe/Berlin")).toEqual({
      date: "2026-12-25",
      time: "06:00",
    });
    const from = Date.UTC(2026, 11, 25, 5);
    expect(parseClock("06:30", from, from + 3_600_000, "Europe/Berlin")).toBe(from + 30 * 60_000);
    expect(parseClock("09:00", from, from + 3_600_000, "Europe/Berlin")).toBeNull();
  });
});
