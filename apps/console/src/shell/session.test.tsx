import { afterEach, describe, expect, it, vi } from "vitest";
import { announceSignIn, reloadOnSignIn, SESSION_CHANNEL } from "./session";

afterEach(() => {
  window.history.replaceState(null, "", window.location.pathname);
});

describe("one session per browser (F-04 §10)", () => {
  it("a tab ending a sign-in strips signed_in and tells the other tabs, which reload", async () => {
    const reload = vi.fn();
    const stop = reloadOnSignIn(reload);
    window.history.replaceState(null, "", `${window.location.pathname}?signed_in=1&x=2`);
    announceSignIn();
    expect(window.location.search).toBe("?x=2");
    await expect.poll(() => reload.mock.calls.length).toBe(1);
    stop();
  });

  it("does nothing on an ordinary load", () => {
    const sent = vi.fn();
    const listener = new BroadcastChannel(SESSION_CHANNEL);
    listener.onmessage = sent;
    announceSignIn();
    listener.close();
    expect(sent).not.toHaveBeenCalled();
  });
});
