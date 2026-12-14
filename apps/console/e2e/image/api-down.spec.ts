/**
 * With the API absent, Nginx answers /v1/me with its problem+json 503 and Can't
 * load shows it, with the same request ID, and counts down (F-02, Goal 6; plan
 * item 64). /v1/me is not intercepted here.
 */
import { expect, test } from "../support/me";

test("Can't load shows Nginx's 503 with its request ID and a countdown", async ({ page }) => {
  const me = page.waitForResponse((response) => response.url().endsWith("/v1/me"));
  await page.goto("/");
  const response = await me;
  expect(response.status()).toBe(503);
  expect(response.headers()["content-type"]).toContain("application/problem+json");
  const requestId = response.headers()["x-request-id"];
  expect(requestId).toMatch(/^[0-9a-f]{32}$/);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).toMatchObject({
    type: "urn:humanagi:problem:api-unavailable",
    status: 503,
    request_id: requestId,
  });

  await expect(
    page.getByRole("heading", { level: 1, name: "Can't load your account" }),
  ).toBeVisible();
  await expect(page.getByText(requestId ?? "")).toBeVisible();
  await expect(page.getByText(/Retrying in \d+ s/)).toBeVisible();
});
