/**
 * Test helpers for the console's end-to-end tests (F-02, plan item 62).
 * `/v1/me` is answered from the shared synthetic personas (`@humanagi/shared/access/fixtures`).
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, test as base, type Page } from "@playwright/test";
import { personaById } from "@humanagi/shared/access/fixtures";
import { SETTINGS_KEY, type Theme } from "../../src/shell/settings";

export const THEMES: readonly Theme[] = ["dark", "light"];

/** A persona id, a problem response, or a network error. */
export type MeAnswer =
  | string
  | { status: number; problem?: Record<string, unknown>; requestId?: string }
  | { networkError: true };

/**
 * Answers `/v1/me` for this page: a persona by id, a problem, or a network
 * error. Sign out is answered too, with a logout URL that comes straight back
 * to `/signed-out`, as Keycloak's logout page does after its confirmation.
 */
export async function answerMe(page: Page, answer: MeAnswer): Promise<void> {
  await page.unroute("**/v1/auth/logout");
  await page.route("**/v1/auth/logout", (route) =>
    route.fulfill({ json: { logoutUrl: "/signed-out" } }),
  );
  await page.unroute("**/v1/me");
  await page.route("**/v1/me", async (route) => {
    if (typeof answer === "string") {
      const persona = personaById(answer);
      if (persona === undefined) throw new Error(`unknown persona ${answer}`);
      return route.fulfill({ json: persona.me });
    }
    if ("networkError" in answer) return route.abort("connectionrefused");
    return route.fulfill({
      status: answer.status,
      contentType: "application/problem+json",
      headers: answer.requestId === undefined ? {} : { "X-Request-Id": answer.requestId },
      body: JSON.stringify({ status: answer.status, ...answer.problem }),
    });
  });
}

export interface PageWatch {
  /** Content Security Policy violations reported in the page. */
  violations: () => Promise<string[]>;
  /** Every request to another origin. */
  otherOrigins: string[];
}

/** Registers, before load, a violation listener and a log of requests to other origins. */
export async function watchPage(page: Page, origin: string): Promise<PageWatch> {
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __cspViolations: string[] }).__cspViolations = seen;
    document.addEventListener("securitypolicyviolation", (event) => {
      seen.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const otherOrigins: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "data:" || url.protocol === "blob:") return;
    if (url.origin !== origin) otherOrigins.push(request.url());
  });
  return {
    violations: () =>
      page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations),
    otherOrigins,
  };
}

/** No axe violations on the page as it is now, once running animations (a dialog fading in) end. */
export async function expectAccessible(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))),
  );
  const { violations } = await new AxeBuilder({ page }).analyze();
  // Each violation names its elements, so a failure says where to look.
  expect(
    violations.map(
      (v) => `${v.id}: ${v.help} at ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
    ),
  ).toEqual([]);
}

/**
 * `theme` seeds the stored settings before the first load, only when none are
 * stored yet, so a theme changed in the test survives a reload.
 */
export const test = base.extend<{ theme: Theme }>({
  theme: ["dark", { option: true }],
  page: async ({ page, theme }, use) => {
    await page.addInitScript(
      ([key, value]) => {
        if (localStorage.getItem(key) === null)
          localStorage.setItem(key, JSON.stringify({ theme: value, navCollapsed: false }));
      },
      [SETTINGS_KEY, theme] as const,
    );
    await use(page);
  },
});

export { expect };
