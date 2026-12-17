// Synthetic test data: not real robots or tokens (CLAUDE.md §5.2).
/** Stubs for the F-07 robot routes in the shell's end-to-end tests. */
import type { Page } from "@playwright/test";

const MODEL = { id: "0d000000-0000-4000-8000-000000000001", code: "A2-W", name: "Unitree A2-W" };
const DAY = 86_400_000;

const robot = (n: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: `0b000000-0000-4000-8000-00000000000${n}`,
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

/** One robot in each certificate state the list shows. */
export function robotList() {
  const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
  return {
    items: [
      robot(1, "Q-07", { certificateState: "valid", notAfter: at(300) }),
      robot(2, "Q-08", { certificateState: "valid", notAfter: at(6.5) }),
      robot(3, "Q-09"),
      robot(4, "Q-10", { certificateState: "token_issued", tokenExpiresAt: at(1) }),
      robot(5, "Q-11", { certificateState: "revoked" }),
      robot(6, "Q-12", { certificateState: "expired", notAfter: at(-2) }),
    ],
    nextCursor: null,
  };
}

/** Answers the model catalogue, every site's robot list, and token issue. */
export async function answerRobotsApi(page: Page): Promise<void> {
  await page.route("**/v1/robot-models", (route) =>
    route.fulfill({ json: [{ ...MODEL, specsStatus: "to_confirm" }] }),
  );
  await page.route(/\/v1\/sites\/[^/]+\/robots\?/, (route) => route.fulfill({ json: robotList() }));
  await page.route(/\/v1\/sites\/[^/]+\/robots\/[^/]+\/enrollment-token$/, (route) =>
    route.fulfill({
      status: 201,
      json: {
        token: "hfe1.synthetic-token-for-the-end-to-end-test",
        tokenId: "70000000-0000-4000-8000-0000000000a1",
        expiresAt: "2026-12-18T10:00:00.000Z",
      },
    }),
  );
}
