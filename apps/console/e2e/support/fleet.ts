// Synthetic test data: not real robots or sites (CLAUDE.md §5.2).
/**
 * F-10: Fleet is the landing page of every fleet.view holder, so shell specs
 * whose persona lands there answer the fleet read and stub the live socket.
 * The live stub says ready and acknowledges every subscribe, as the server does.
 */
import type { Page } from "@playwright/test";
import { FLEET_RESPONSE } from "../../src/pages/fleet/fixtures/synthetic/fleet";

export async function answerFleetApi(page: Page): Promise<void> {
  await page.route("**/v1/fleet**", (route) => {
    const url = new URL(route.request().url());
    const robotId = url.searchParams.get("robotId");
    const robots = FLEET_RESPONSE.robots.filter((r) => robotId === null || r.id === robotId);
    // A fresh lease, so the fixture's robots read online whenever the test runs.
    return route.fulfill({
      json: { ...FLEET_RESPONSE, serverTime: new Date().toISOString(), robots },
    });
  });
  await page.routeWebSocket("**/v1/live**", (ws) => {
    ws.send(JSON.stringify({ type: "ready" }));
    ws.onMessage((message) => {
      const m = JSON.parse(String(message)) as { op?: string; site?: string };
      if (m.op === "subscribe") ws.send(JSON.stringify({ type: "subscribed", site: m.site }));
    });
  });
}
