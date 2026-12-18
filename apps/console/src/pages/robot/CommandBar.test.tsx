// Synthetic test data: not real tenants, sites, robots or commands (CLAUDE.md §5.2).
/**
 * The command bar on screen 02 in both themes (F-10, plan item 20): who sees
 * it, the gates with robots that support all verbs, some, or have not
 * reported, the requests each verb sends, the server's outcome, the sending
 * tab's banner with Retry on the same command ID, and the send-a-new-stop
 * prompt with its confirm step.
 */
import { personaById, SITE_A } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi, type Handler } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";
import { FLEET_RESPONSE, FLEET_ROBOTS, SERVER_TIME } from "../fleet/fixtures/synthetic/fleet";

type Row = (typeof FLEET_ROBOTS)[number] & Record<string, unknown>;

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

/** A fixture robot moved to Site A, where the operator persona may command robots. */
function robotNamed(name: string, over: Record<string, unknown> = {}): Row {
  const r = FLEET_ROBOTS.find((x) => x.name === name);
  if (r === undefined) throw new Error(name);
  return { ...r, siteId: SITE_A, ...over };
}

const FLEET_ONLY = new Set(["id", "name", "siteId", "role", "model", "latestStop"]);
function stateOf(r: Row, latest: Record<string, unknown>) {
  return {
    ...Object.fromEntries(Object.entries(r).filter(([k]) => !FLEET_ONLY.has(k))),
    serverTime: SERVER_TIME,
    online: true,
    missionResult: null,
    errorMessage: null,
    pose: null,
    latestCommands: { stopRequest: null, endMission: null, reset: null, ...latest },
  };
}

const command = (verb: string, state: string, extra: Record<string, unknown> = {}) => ({
  commandId: "c0000000-0000-4000-8000-00000000ab01",
  robotId: "0b000000-0000-4000-8000-000000000003",
  verb,
  state,
  revision: "",
  ttlMs: 30_000,
  issuedAt: "2026-12-18T09:59:00.000Z",
  expiresAt: "2026-12-18T09:59:30.000Z",
  rejectReason: null,
  missionResult: null,
  answeredAt: null,
  issuedBy: "Olga Operator (synthetic)",
  ...extra,
});

function routes(r: Row, opts: { latest?: Record<string, unknown>; post?: Handler } = {}) {
  return stubApi({
    "GET /v1/fleet": () => ({ body: { ...FLEET_RESPONSE, robots: [r] } }),
    [`GET /v1/sites/${SITE_A}/robots/${r.id}/state`]: () => ({
      body: stateOf(r, opts.latest ?? {}),
    }),
    [`POST /v1/sites/${SITE_A}/robots/${r.id}/commands`]:
      opts.post ??
      ((body) => ({ status: 202, body: command("x", "queued", body as Record<string, unknown>) })),
  });
}

const open = (r: Row, as = "operator") =>
  renderApp({ path: `/fleet/${r.id}`, me: persona(as), features: productionFeatures });

const posted = (api: ReturnType<typeof stubApi>) =>
  api.calls.filter((c) => c.method === "POST").map((c) => c.body as Record<string, unknown>);

/** Holds the Stop button for 700 ms with the pointer. */
async function holdStop(name: string) {
  const button = page.getByRole("button", { name: `Stop ${name}` });
  await expect.element(button).toBeVisible();
  const el = button.element();
  el.dispatchEvent(new PointerEvent("pointerdown", { button: 0, bubbles: true }));
  await new Promise((r) => setTimeout(r, 700));
  el.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the command bar (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("is not shown to a person without robots.command at the robot's site", async () => {
      const r = robotNamed("Q-03");
      routes(r);
      open(r, "viewer");
      await expect.element(page.getByRole("heading", { name: "Q-03" })).toBeVisible();
      expect(page.getByRole("region", { name: "Commands" }).elements()).toHaveLength(0);
    });

    it("offers a running robot its verbs: End mission by its effect, Reset disabled, Stop with its hint", async () => {
      const r = robotNamed("Q-03");
      routes(r);
      open(r);
      const bar = page.getByRole("region", { name: "Commands" });
      await expect
        .element(bar.getByRole("button", { name: "Return to mission home" }))
        .toBeEnabled();
      await expect
        .element(bar.getByRole("button", { name: "Reset Q-03" }))
        .toHaveAttribute("aria-disabled", "true");
      await expect
        .element(bar.getByRole("button", { name: "Reset Q-03" }))
        .toHaveAccessibleDescription("No error to reset");
      await expect.element(bar.getByRole("button", { name: "Stop Q-03" })).toBeVisible();
      await expect.element(bar.getByText("Not an emergency stop", { exact: false })).toBeVisible();
      await expect
        .element(bar.getByText("Q-03 will hold an error until someone resets it."))
        .toBeVisible();
    });

    it("hides the verbs a robot does not support, never Stop; keeps them for one that has not reported", async () => {
      const some = robotNamed("Q-03", {
        supportedCommands: [{ verb: "stop_request", effect: null }],
      });
      routes(some);
      open(some);
      const bar = page.getByRole("region", { name: "Commands" });
      await expect.element(bar.getByRole("button", { name: "Stop Q-03" })).toBeVisible();
      expect(bar.getByRole("button", { name: /mission/ }).elements()).toHaveLength(0);
      expect(bar.getByText("will hold an error", { exact: false }).elements()).toHaveLength(0);
      unmountApp();
      vi.restoreAllMocks();
      const unknown = robotNamed("Q-03", { supportedCommands: null, allowedCommands: null });
      routes(unknown);
      open(unknown);
      await expect.element(page.getByRole("button", { name: "End mission" })).toBeEnabled();
    });

    it("disables all but Stop while the robot is offline", async () => {
      const r = robotNamed("Q-03", { onlineUntil: "2026-12-18T09:59:00.000Z" });
      routes(r);
      open(r);
      const bar = page.getByRole("region", { name: "Commands" });
      await expect
        .element(bar.getByRole("button", { name: "Return to mission home" }))
        .toHaveAccessibleDescription("Robot offline");
      await expect.element(bar.getByRole("button", { name: "Stop Q-03" })).toBeEnabled();
    });

    it("sends End mission with the run as its revision and a 10 s lifetime, and Stop held for 600 ms with 30 s", async () => {
      const r = robotNamed("Q-03");
      const api = routes(r);
      open(r);
      await page.getByRole("button", { name: "Return to mission home" }).click();
      await expect.poll(() => posted(api).length).toBe(1);
      expect(posted(api)[0]).toMatchObject({
        verb: "end_mission",
        revision: r.runId,
        ttlMs: 10_000,
      });
      await holdStop("Q-03");
      await expect.poll(() => posted(api).length).toBe(2);
      const stop = posted(api)[1];
      expect(stop).toMatchObject({ verb: "stop_request", ttlMs: 30_000 });
      expect(stop).not.toHaveProperty("revision");
    });

    it("shows the server's outcome with the command ID", async () => {
      const r = robotNamed("Q-03");
      routes(r, { latest: { endMission: command("end_mission", "accepted") } });
      open(r);
      await expect.element(page.getByText("Accepted by Q-03")).toBeVisible();
      await expect.element(page.getByText("c0000000-0000-4000-8000-00000000ab01")).toBeVisible();
    });

    it("says a stop was not sent on 503, with the hint, and retries the same command ID", async () => {
      const r = robotNamed("Q-03");
      const api = routes(r, {
        post: () => ({
          status: 503,
          body: { type: "urn:humanagi:problem:command-not-queued", title: "x", status: 503 },
        }),
      });
      open(r);
      await holdStop("Q-03");
      await expect.element(page.getByText("Stop request not sent")).toBeVisible();
      await page.getByRole("button", { name: "Retry" }).click();
      await expect.poll(() => posted(api).length).toBe(2);
      expect(posted(api)[1]?.["commandId"]).toBe(posted(api)[0]?.["commandId"]);
    });

    it("says to wait on 429", async () => {
      const r = robotNamed("Q-03");
      routes(r, {
        post: () => ({
          status: 429,
          body: { type: "urn:humanagi:problem:rate-limited", title: "x", status: 429 },
        }),
      });
      open(r);
      await page.getByRole("button", { name: "Return to mission home" }).click();
      await expect
        .element(page.getByText("Too many commands from this session. Wait a minute."))
        .toBeVisible();
      expect(page.getByRole("button", { name: "Retry" }).elements()).toHaveLength(0);
    });

    it("offers a new stop, with a new command ID and a confirm step, when a stop expired", async () => {
      const r = robotNamed("Q-03");
      const api = routes(r, { latest: { stopRequest: command("stop_request", "expired") } });
      open(r);
      await expect
        .element(page.getByText("Not confirmed: Q-03 did not receive the stop"))
        .toBeVisible();
      await page.getByRole("button", { name: "Send a new stop" }).click();
      await page.getByRole("button", { name: "Stop Q-03" }).last().click();
      await expect.poll(() => posted(api).length).toBe(1);
      expect(posted(api)[0]?.["commandId"]).not.toBe("c0000000-0000-4000-8000-00000000ab01");
    });

    it("prompts for a new stop when the robot came back still running after its stop expired", async () => {
      const r = robotNamed("Q-11");
      routes(r);
      open(r);
      await expect.element(page.getByText("Q-11 is back online and still running")).toBeVisible();
    });
  });
}
