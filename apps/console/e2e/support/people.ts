// Synthetic test data: not real people or sites (CLAUDE.md §5.2).
/** Stubs for the F-31 routes in the shell's end-to-end tests. */
import type { Page } from "@playwright/test";
import { SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";

export const SITES = {
  items: [
    {
      id: SITE_A,
      name: "Plant North",
      timezone: "Europe/Skopje",
      address: "Road 1",
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
    {
      id: SITE_B,
      name: "Plant South",
      timezone: "UTC",
      address: null,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
  ],
  nextCursor: null,
};

export const PEOPLE = {
  items: [
    {
      membershipId: "8c2f0c4b-0000-4000-8000-000000000001",
      personId: "7b2f0c4b-0000-4000-8000-000000000001",
      name: "Ana Invitee",
      email: "ana@example.test",
      status: "invited",
      invitedUntil: "2030-01-01T00:00:00.000Z",
      invitedBy: { personId: "9c2d3e4f-0000-4000-8000-000000000002", name: "Tara Admin" },
      joinedWithCode: true,
      grants: [{ grantId: "g-1", role: "operator", siteId: SITE_A, readOnly: false }],
    },
    {
      membershipId: "8c2f0c4b-0000-4000-8000-000000000002",
      personId: "7b2f0c4b-0000-4000-8000-000000000002",
      name: "Bo Viewer",
      email: "bo@example.test",
      status: "suspended",
      invitedUntil: null,
      invitedBy: null,
      joinedWithCode: false,
      grants: [{ grantId: "g-2", role: "viewer", siteId: null, readOnly: false }],
    },
  ],
  nextCursor: null,
};

/** Answers the sites and people lists (every site's people list too). */
export async function answerPeopleApi(page: Page): Promise<void> {
  await page.route("**/v1/sites?*", (route) => route.fulfill({ json: SITES }));
  await page.route("**/v1/people?*", (route) => route.fulfill({ json: PEOPLE }));
  await page.route(/\/v1\/sites\/[^/]+\/people\?/, (route) => route.fulfill({ json: PEOPLE }));
}
