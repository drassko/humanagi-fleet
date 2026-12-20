// Synthetic test data (CLAUDE.md §5.2).
/**
 * LiveProvider (F-10, Technical Plan §4): one client per mount, started and
 * stopped with it; robot events refresh that robot's queries 250 ms after the
 * last; a burst of site reloads becomes one fleet reload; a certificate change
 * reloads the fleet and the Robots page; pages' watches reach the client.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { robotCapturesKey, robotUploadsKey } from "../pages/robot/capture-api";
import { sensorKitKey } from "../pages/robot/sensor-api";
import { fakeLive } from "../test/fake-live";
import {
  LIVE_DEBOUNCE_MS,
  LiveProvider,
  reloadSites,
  STANDALONE_ROW_META,
  useWatchSites,
} from "./LiveProvider";

const SITE_A = "5a1e0000-0000-4000-8000-000000000001";
const SITE_B = "5a1e0000-0000-4000-8000-000000000002";
const ROBOT = "0b000000-0000-4000-8000-000000000001";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  vi.useRealTimers();
});

function Watcher({ sites }: { sites: string[] }) {
  useWatchSites(sites);
  return null;
}

function mount(sites: string[] = [SITE_A]) {
  const live = fakeLive();
  const queryClient = new QueryClient();
  const invalidated: unknown[] = [];
  vi.spyOn(queryClient, "invalidateQueries").mockImplementation((filters) => {
    invalidated.push(filters?.queryKey);
    return Promise.resolve();
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (s: string[]) =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <LiveProvider createClient={live.create}>
          <Watcher sites={s} />
        </LiveProvider>
      </QueryClientProvider>,
    );
  render(sites);
  return { live, invalidated, render };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("LiveProvider", () => {
  it("starts one client on mount and stops it on unmount", async () => {
    const { live } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    expect(live.last().started).toBe(true);
    root?.unmount();
    root = undefined;
    expect(live.last().stopped).toBe(true);
  });

  it("refreshes a robot's fleet row and state once, 250 ms after its last event", async () => {
    const { live, invalidated } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    live.last().event({ type: "robot.state", siteId: SITE_A, robotId: ROBOT });
    live.last().event({ type: "robot.command.changed", siteId: SITE_A, robotId: ROBOT });
    expect(invalidated).toEqual([]);
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(invalidated).toEqual([
      ["fleet-robot", ROBOT],
      ["robot-state", ROBOT],
    ]);
  });

  it("reloads the fleet and the robot queries once for a burst of site reloads", async () => {
    const { live, invalidated } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    live.last().siteReloaded(SITE_A);
    live.last().siteReloaded(SITE_B);
    live.last().siteReloaded(null);
    await wait(LIVE_DEBOUNCE_MS + 100);
    // A robot page that missed an event before its subscription reads again; of the fleet
    // rows, only the standalone ones (screen 02's), which no fleet query fills.
    expect(invalidated).toEqual([
      ["fleet"],
      ["robot-state"],
      ["sensor-kit"],
      ["robot-captures"],
      ["robot-uploads"],
      ["fleet-robot"],
    ]);
  });

  it("reloads a standalone fleet row on a site reload, and leaves the fleet's card rows alone", () => {
    const queryClient = new QueryClient();
    const cache = queryClient.getQueryCache();
    const card = cache.build(queryClient, { queryKey: ["fleet-robot", "card"] });
    const page = cache.build(queryClient, {
      queryKey: ["fleet-robot", "page"],
      meta: STANDALONE_ROW_META,
    });
    const state = cache.build(queryClient, { queryKey: ["robot-state", "page"] });
    for (const q of [card, page, state]) q.setData({});
    reloadSites(queryClient);
    expect(card.state.isInvalidated).toBe(false);
    expect(page.state.isInvalidated).toBe(true);
    expect(state.state.isInvalidated).toBe(true);
  });

  it("reloads the fleet and the Robots page's list on a certificate change, at once", async () => {
    const { live, invalidated } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    live.last().event({ type: "robot.certificate.changed", siteId: SITE_A, robotId: ROBOT });
    expect(invalidated).toEqual([["fleet"], ["robots", SITE_A]]);
  });

  it("refreshes the robot's sensor kit on robot.sensors.changed, at once (F-11)", async () => {
    const { live, invalidated } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    live.last().event({ type: "robot.sensors.changed", siteId: SITE_A, robotId: ROBOT });
    // The shell names the key itself (it imports no page module); it must stay the page's key.
    expect(invalidated).toEqual([sensorKitKey(ROBOT)]);
  });

  it("refreshes the robot's captures and uploads once, 250 ms after its last capture event (F-12)", async () => {
    const { live, invalidated } = mount();
    await expect.poll(() => live.clients.length).toBe(1);
    for (let i = 0; i < 5; i += 1) {
      live.last().event({ type: "robot.captures.changed", siteId: SITE_A, robotId: ROBOT });
    }
    expect(invalidated).toEqual([]);
    await wait(LIVE_DEBOUNCE_MS + 100);
    // The shell names the keys itself; they must stay the page's keys.
    expect(invalidated).toEqual([robotCapturesKey(ROBOT), robotUploadsKey(ROBOT)]);
  });

  it("passes pages' watches to the client, and releases them", async () => {
    const { live, render } = mount([SITE_A, SITE_B]);
    await expect
      .poll(() => [...live.last().watched.keys()].sort())
      .toEqual([SITE_A, SITE_B].sort());
    render([SITE_B]);
    await expect.poll(() => [...live.last().watched.keys()]).toEqual([SITE_B]);
  });
});
