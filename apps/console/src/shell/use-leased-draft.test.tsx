// Synthetic test data (CLAUDE.md §5.2).
/**
 * The lease part of a leased draft (F-17a TP §4; plan item 2): the save and
 * renewal timers run only while editing, and save problems either reload the
 * draft or turn the page read-only, as the map editor did before the extraction.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../pages/people-api";
import {
  RENEW_MS,
  SAVE_MS,
  leaseProblem,
  useLeaseTimers,
  type LeaseTimers,
} from "./use-leased-draft";

afterEach(() => {
  vi.useRealTimers();
});

function Harness(props: LeaseTimers) {
  useLeaseTimers(props);
  return null;
}

function mount(props: LeaseTimers): () => void {
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Harness {...props} />));
  return () => act(() => root.unmount());
}

describe("leaseProblem", () => {
  const err = (type: string) => new ApiError(409, type, undefined, undefined);
  it("reloads on a stale revision", () => {
    expect(leaseProblem(err("draft-revision-stale"), "map-not-current")).toBe("reload");
  });
  it("turns read-only on a take-over, a lapsed lease or the closed type", () => {
    expect(leaseProblem(err("draft-taken-over"), "map-not-current")).toBe("readonly");
    expect(leaseProblem(err("lease-required"), "map-not-current")).toBe("readonly");
    expect(leaseProblem(err("map-not-current"), "map-not-current")).toBe("readonly");
    expect(leaseProblem(err("route-published"), "route-published")).toBe("readonly");
  });
  it("leaves other problems to the page", () => {
    expect(leaseProblem(err("route-published"), "map-not-current")).toBe("other");
    expect(leaseProblem(new Error("network"), "map-not-current")).toBe("other");
  });
});

describe("useLeaseTimers", () => {
  it("saves every 2 s and renews every 30 s while editing", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const renew = vi.fn(() => Promise.resolve());
    const unmount = mount({ editing: true, save, renew, onLost: vi.fn() });
    act(() => void vi.advanceTimersByTime(SAVE_MS * 3));
    expect(save).toHaveBeenCalledTimes(3);
    act(() => void vi.advanceTimersByTime(RENEW_MS));
    expect(renew).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("runs nothing while not editing", () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const renew = vi.fn(() => Promise.resolve());
    const unmount = mount({ editing: false, save, renew, onLost: vi.fn() });
    act(() => void vi.advanceTimersByTime(RENEW_MS * 2));
    expect(save).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
    unmount();
  });

  it("reports a failed renewal", async () => {
    vi.useFakeTimers();
    const lost = new ApiError(409, "lease-required", undefined, undefined);
    const onLost = vi.fn();
    const unmount = mount({
      editing: true,
      save: vi.fn(),
      renew: () => Promise.reject(lost),
      onLost,
    });
    await act(async () => {
      vi.advanceTimersByTime(RENEW_MS);
      await Promise.resolve();
    });
    expect(onLost).toHaveBeenCalledWith(lost);
    unmount();
  });
});
