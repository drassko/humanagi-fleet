// Synthetic connection settings (CLAUDE.md §5.2): no database is reached; pg.Client is faked.
/**
 * openDedicatedClient under concurrent callers (the 2027-01-01 outage finding):
 * callers that find no client share one connection attempt, and a failed query
 * drops only the client it used, never a newer one another caller opened.
 */
import { describe, expect, it, vi } from "vitest";

const made: FakeClient[] = [];

class FakeClient {
  connected = false;
  ended = false;
  failNext = false;
  private handlers: (() => void)[] = [];
  constructor() {
    made.push(this);
  }
  on(_event: string, fn: () => void) {
    this.handlers.push(fn);
  }
  async connect() {
    await new Promise((r) => setTimeout(r, 10));
    this.connected = true;
  }
  async query() {
    await Promise.resolve();
    if (this.failNext) {
      this.failNext = false;
      throw new Error("connection terminated");
    }
    return { rows: [{ ok: true }] };
  }
  async end() {
    this.ended = true;
    await Promise.resolve();
  }
}

vi.mock("pg", () => ({ default: { Client: FakeClient }, Client: FakeClient }));

const { openDedicatedClient } = await import("./robot-link.js");

const CONN = {
  host: "db.invalid",
  port: 5432,
  database: "synthetic",
  user: "synthetic",
  password: "synthetic",
  // connectionSettings reads the CA file; any readable file will do for a faked client.
  caFile: new URL(import.meta.url).pathname,
};

describe("openDedicatedClient", () => {
  it("opens one connection for callers that arrive while none is held", async () => {
    made.length = 0;
    const db = openDedicatedClient(CONN, { applicationName: "t" });
    const rows = await Promise.all([
      db.query("SELECT 1"),
      db.query("SELECT 2"),
      db.query("SELECT 3"),
    ]);
    expect(rows).toHaveLength(3);
    expect(made).toHaveLength(1);
  });

  it("drops only the client a failed query used", async () => {
    made.length = 0;
    const db = openDedicatedClient(CONN, { applicationName: "t" });
    await db.query("SELECT 1");
    const first = made[0];
    if (first === undefined) throw new Error("no client");
    first.failNext = true;
    await expect(db.query("SELECT 2")).rejects.toThrow("connection terminated");
    expect(first.ended).toBe(true);
    // The next query opens a new client; a late failure of the old one does not end it.
    await db.query("SELECT 3");
    const second = made[1];
    expect(second?.ended).toBe(false);
    await db.query("SELECT 4");
    expect(made).toHaveLength(2);
  });
});
