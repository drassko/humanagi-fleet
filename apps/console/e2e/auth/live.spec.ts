// Synthetic test data (CLAUDE.md §5.2): a site under the stack's synthetic tenant; not real data.
/**
 * The live-event socket end to end on the dev stack (F-09): the signed-in
 * tenant admin's page opens `/v1/live` through Nginx, under the console's
 * dev headers (whose `connect-src 'self'` is the same as production's),
 * subscribes a site it created, and receives an event published with
 * `pg_notify`. The cross-tenant cases are in services/api/src/live/route.test.ts.
 */
import { expect, test } from "@playwright/test";
import { sql, statePath } from "./stack";

test.use({ storageState: statePath("tenantAdmin") });

interface LiveWindow {
  __live: { type: string; site?: string; siteId?: string }[];
}

test("a subscribed site's event arrives over the live socket", async ({ page }) => {
  await page.goto("/");
  const me = await page.evaluate(async () => {
    const response = await fetch("/v1/me");
    return (await response.json()) as { tenant: { id: string } | null };
  });
  const tenantId = me.tenant?.id ?? "";
  expect(tenantId).not.toBe("");
  const context = `tenant:${tenantId}`;

  const site = await page.evaluate(
    async ({ context, name }) => {
      const response = await fetch("/v1/sites", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-HF-Context": context },
        body: JSON.stringify({ name, timezone: "UTC" }),
      });
      if (response.status !== 201) throw new Error(`site not created: ${response.status}`);
      return (await response.json()) as { id: string };
    },
    { context, name: `Live site ${Date.now().toString(36)}` },
  );

  await page.evaluate(
    ({ context, site }) =>
      new Promise<void>((resolve, reject) => {
        const w = window as unknown as LiveWindow;
        w.__live = [];
        const ws = new WebSocket(
          `wss://${location.host}/v1/live?context=${encodeURIComponent(context)}`,
        );
        ws.onmessage = (e: MessageEvent<string>) => {
          const m = JSON.parse(e.data) as LiveWindow["__live"][number];
          w.__live.push(m);
          if (m.type === "ready") ws.send(JSON.stringify({ op: "subscribe", site }));
          if (m.type === "subscribed") resolve();
        };
        ws.onclose = (e) => reject(new Error(`live socket closed: ${e.code}`));
        setTimeout(() => reject(new Error("no subscription within 10 s")), 10_000);
      }),
    { context, site: site.id },
  );

  const event = {
    v: 1,
    type: "test.ping",
    tenantId,
    siteId: site.id,
    at: new Date().toISOString(),
  };
  sql(`SELECT pg_notify('hf_live_test', '${JSON.stringify(event)}')`);

  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as LiveWindow).__live.filter((m) => m.type === "test.ping"),
      ),
    )
    .toEqual([event]);
});
