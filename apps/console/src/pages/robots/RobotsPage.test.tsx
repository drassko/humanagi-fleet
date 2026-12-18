// Synthetic test data: not real tenants, sites, robots or tokens (CLAUDE.md §5.2).
/**
 * The Robots page by role and theme (F-07, plan item 34): what each role sees
 * and may do, the certificate states and warnings, the token shown once, and
 * the retire confirmation.
 */
import { personaById, SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { stubApi } from "../../test/fake-api";
import { fakeLive } from "../../test/fake-live";
import { renderApp, unmountApp } from "../../test/render-app";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};

const site = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Skopje",
  address: null,
  updatedAt: "2026-12-17T10:00:00.000Z",
});

const MODEL = { id: "0d000000-0000-4000-8000-000000000001", code: "A2-W", name: "Unitree A2-W" };
const DAY = 86_400_000;
const robot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  model: MODEL,
  hardwareSerial: `SN-${name}`,
  role: "inspection",
  legacyName: null,
  certificateState: "not_enrolled",
  notAfter: null,
  tokenExpiresAt: null,
  ...extra,
});

const ROBOT_1 = "0b000000-0000-4000-8000-000000000001";
const ROBOT_2 = "0b000000-0000-4000-8000-000000000002";
const ROBOT_3 = "0b000000-0000-4000-8000-000000000003";
const TOKEN = "hfe1.synthetic-token-for-the-test";

function routes(extra: Record<string, (body: unknown) => { status?: number; body: unknown }> = {}) {
  return stubApi({
    "GET /v1/sites": () => ({
      body: { items: [site(SITE_A, "Plant North"), site(SITE_B, "Plant South")], nextCursor: null },
    }),
    "GET /v1/robot-models": () => ({ body: [{ ...MODEL, specsStatus: "to_confirm" }] }),
    [`GET /v1/sites/${SITE_A}/robots`]: () => ({
      body: {
        items: [
          robot(ROBOT_1, "Q-07", {
            certificateState: "valid",
            notAfter: new Date(Date.now() + 300 * DAY).toISOString(),
          }),
          robot(ROBOT_2, "Q-08", {
            certificateState: "valid",
            notAfter: new Date(Date.now() + 25.5 * DAY).toISOString(),
          }),
          robot(ROBOT_3, "Q-09"),
          robot("0b000000-0000-4000-8000-000000000004", "Q-10", {
            certificateState: "valid",
            notAfter: new Date(Date.now() + 5.5 * DAY).toISOString(),
          }),
          robot("0b000000-0000-4000-8000-000000000005", "Q-11", {
            certificateState: "token_issued",
            tokenExpiresAt: "2026-12-18T09:30:00.000Z",
          }),
        ],
        nextCursor: null,
      },
    }),
    ...extra,
  });
}

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

for (const theme of ["dark", "light"] as const) {
  describe(`the Robots page (${theme})`, () => {
    beforeEach(() => {
      document.documentElement.dataset.theme = theme;
    });

    it("shows a tenant admin the site's robots, their certificate states, and every action", async () => {
      routes();
      renderApp({ path: "/robots", me: persona("tenant-admin"), features: productionFeatures });
      await expect.element(page.getByRole("heading", { name: "Robots" })).toBeVisible();
      await expect.element(page.getByText("Q-07")).toBeVisible();
      await expect.element(page.getByText("Not enrolled")).toBeVisible();
      await expect.element(page.getByText("Expires in 25 days", { exact: false })).toBeVisible();
      await expect
        .element(page.getByText("Expires in 5 days, enroll again", { exact: false }))
        .toBeVisible();
      await expect.element(page.getByText("· until 2026-12-18 09:30 UTC")).toBeVisible();
      await expect.element(page.getByRole("button", { name: "Register robot" })).toBeVisible();
      await page.getByRole("button", { name: "Actions for Q-07" }).click();
      await expect
        .element(page.getByRole("menuitem", { name: "Issue enrollment token" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: "Revoke certificate" }))
        .toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Move Q-07" })).toBeVisible();
      await expect.element(page.getByRole("menuitem", { name: "Retire Q-07" })).toBeVisible();
    });

    it("reloads the list when a robot's certificate changes at its site (F-10)", async () => {
      const api = routes();
      const live = fakeLive();
      renderApp({
        path: "/robots",
        me: persona("tenant-admin"),
        features: productionFeatures,
        live,
      });
      await expect.element(page.getByText("Q-07")).toBeVisible();
      await expect.poll(() => [...live.last().watched.keys()]).toEqual([SITE_A]);
      const lists = () => api.calls.filter((c) => c.path === `/v1/sites/${SITE_A}/robots`).length;
      const before = lists();
      live.last().event({ type: "robot.certificate.changed", siteId: SITE_A, robotId: ROBOT_1 });
      await expect.poll(lists).toBe(before + 1);
    });

    it("never offers a site manager the token actions, and says who issues tokens", async () => {
      routes();
      renderApp({ path: "/robots", me: persona("site-manager"), features: productionFeatures });
      await expect.element(page.getByText("Q-09")).toBeVisible();
      await expect
        .element(page.getByText("A tenant admin issues the enrollment tokens robots need."))
        .toBeVisible();
      await page.getByRole("button", { name: "Actions for Q-09" }).click();
      await expect.element(page.getByRole("menuitem", { name: "Retire Q-09" })).toBeVisible();
      expect(
        page.getByRole("menuitem", { name: "Issue enrollment token" }).elements(),
      ).toHaveLength(0);
    });

    it("shows the token once, with how to use it", async () => {
      routes({
        [`POST /v1/sites/${SITE_A}/robots/${ROBOT_3}/enrollment-token`]: () => ({
          status: 201,
          body: {
            token: TOKEN,
            tokenId: "70000000-0000-4000-8000-0000000000a1",
            expiresAt: "2026-12-18T10:00:00.000Z",
          },
        }),
      });
      renderApp({ path: "/robots", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Actions for Q-09" }).click();
      await page.getByRole("menuitem", { name: "Issue enrollment token" }).click();
      await expect
        .element(page.getByRole("heading", { name: "Enrollment token for Q-09" }))
        .toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Enrollment token" }))
        .toHaveValue(TOKEN);
      await expect
        .element(page.getByText("Closing this dialog loses the token", { exact: false }))
        .toBeVisible();
      await page.getByRole("button", { name: "Done" }).click();
      expect(page.getByRole("textbox", { name: "Enrollment token" }).elements()).toHaveLength(0);
    });

    it("registers a robot with its model, serial and role", async () => {
      const api = routes({
        [`POST /v1/sites/${SITE_A}/robots`]: (body) => ({
          status: 201,
          body: robot(ROBOT_3, (body as { name: string }).name),
        }),
      });
      renderApp({ path: "/robots", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Register robot" }).click();
      await page.getByRole("textbox", { name: "Name" }).fill("Q-10");
      await page.getByRole("combobox", { name: "Model" }).click();
      await page.getByRole("option", { name: "A2-W · Unitree A2-W" }).click();
      await page.getByRole("textbox", { name: "Serial number" }).fill("A2W-0042");
      await page.getByRole("combobox", { name: "Role" }).click();
      await page.getByRole("option", { name: "Inspection" }).click();
      await expect
        .element(page.getByText("Physical specs: To confirm (robot specs pending)"))
        .toBeVisible();
      await page.getByRole("button", { name: "Register robot" }).last().click();
      await expect.poll(() => api.calls.some((c) => c.method === "POST")).toBe(true);
      expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
        name: "Q-10",
        modelId: MODEL.id,
        hardwareSerial: "A2W-0042",
        role: "inspection",
      });
    });

    it("says what revoking does before it happens, and promises nothing F-08 has not built", async () => {
      const api = routes({
        [`POST /v1/sites/${SITE_A}/robots/${ROBOT_1}/revoke`]: () => ({
          body: robot(ROBOT_1, "Q-07", { certificateState: "revoked" }),
        }),
      });
      renderApp({ path: "/robots", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Actions for Q-07" }).click();
      await page.getByRole("menuitem", { name: "Revoke certificate" }).click();
      await expect
        .element(page.getByText("Q-07 cannot connect until it enrolls again with a new token."))
        .toBeVisible();
      expect(page.getByText("60 seconds", { exact: false }).elements()).toHaveLength(0);
      await page.getByRole("button", { name: "Revoke Q-07's certificate" }).click();
      await expect.poll(() => api.calls.some((c) => c.path.endsWith("/revoke"))).toBe(true);
    });

    it("says what retiring does before it happens", async () => {
      const api = routes({
        [`POST /v1/sites/${SITE_A}/robots/${ROBOT_1}/retire`]: () => ({
          body: robot(ROBOT_1, "Q-07", { certificateState: "retired" }),
        }),
      });
      renderApp({ path: "/robots", me: persona("tenant-admin"), features: productionFeatures });
      await page.getByRole("button", { name: "Actions for Q-07" }).click();
      await page.getByRole("menuitem", { name: "Retire Q-07" }).click();
      await expect
        .element(page.getByText("its serial number and name are freed", { exact: false }))
        .toBeVisible();
      await page.getByRole("button", { name: "Retire Q-07" }).click();
      await expect.poll(() => api.calls.some((c) => c.path.endsWith("/retire"))).toBe(true);
    });
  });
}
