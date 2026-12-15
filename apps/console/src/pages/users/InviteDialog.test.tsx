// Synthetic test data: not real people or sites (CLAUDE.md §5.2).
/**
 * Inviting from the Users page (F-31, plan item 26): the shown-once code, the
 * "already chose a password" sentence on reissue, the domain refusal, and a
 * Retry that keeps the invitation ID.
 */
import { personaById, SITE_A } from "@humanagi/shared/access/fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { productionFeatures } from "../../features";
import { problem, stubApi } from "../../test/fake-api";
import { renderApp, unmountApp } from "../../test/render-app";

const persona = (id: string) => {
  const p = personaById(id);
  if (p === undefined) throw new Error(id);
  return p.me;
};
const SITES = {
  items: [
    {
      id: SITE_A,
      name: "Plant North",
      timezone: "UTC",
      address: null,
      updatedAt: "2026-12-17T10:00:00.000Z",
    },
  ],
  nextCursor: null,
};
const INVITATION = {
  membershipId: "8c2f0c4b-0000-4000-8000-000000000002",
  invitedUntil: "2026-12-24T10:00:00.000Z",
  link: "https://console.example.test/v1/auth/login?intent=tenant&org=tenant-a&login_hint=ana%40example.test",
  code: "CODEABCDEFGHJKLMNPQR",
};

afterEach(() => {
  unmountApp();
  vi.restoreAllMocks();
});

async function fillInvite() {
  await page.getByRole("button", { name: "Invite a person" }).click();
  await page.getByRole("textbox", { name: "Email" }).fill("ana@example.test");
  await page.getByRole("textbox", { name: "First name" }).fill("Ana");
  await page.getByRole("textbox", { name: "Last name" }).fill("Invitee");
  await page.getByRole("combobox", { name: "Role" }).click();
  await page.getByRole("option", { name: "Viewer" }).click();
}

describe("inviting", () => {
  it("shows the link and the code once", async () => {
    stubApi({
      "GET /v1/sites": () => ({ body: SITES }),
      "GET /v1/people": () => ({ body: { items: [], nextCursor: null } }),
      "POST /v1/invitations": () => ({ status: 201, body: INVITATION }),
    });
    renderApp({ path: "/users", me: persona("tenant-admin"), features: productionFeatures });
    await fillInvite();
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect.element(page.getByText("Invitation for Ana created")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Invitation link" }))
      .toHaveValue(INVITATION.link);
    await expect
      .element(page.getByText("Send the link and the code separately", { exact: false }))
      .toBeVisible();
  });

  it("explains a domain refusal and keeps the ID across a Retry", async () => {
    let attempt = 0;
    const api = stubApi({
      "GET /v1/sites": () => ({ body: SITES }),
      "GET /v1/people": () => ({ body: { items: [], nextCursor: null } }),
      "POST /v1/invitations": () => {
        attempt += 1;
        return attempt === 1
          ? problem("service-unavailable", 503)
          : problem("email-domain-not-allowed", 403);
      },
    });
    renderApp({ path: "/users", me: persona("tenant-admin"), features: productionFeatures });
    await fillInvite();
    await page.getByRole("button", { name: "Send invitation" }).click();
    await expect.element(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect
      .element(
        page.getByText("New accounts can only use this tenant's email domains", { exact: false }),
      )
      .toBeVisible();
    const ids = api.calls
      .filter((c) => c.method === "POST")
      .map((c) => (c.body as { invitationId: string }).invitationId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("says no new code is needed when the invitee already chose a password", async () => {
    const invited = {
      membershipId: INVITATION.membershipId,
      personId: "7b2f0c4b-0000-4000-8000-000000000002",
      name: "Ana Invitee",
      email: "ana@example.test",
      status: "invited",
      invitedUntil: "2026-12-01T00:00:00.000Z",
      invitedBy: null,
      joinedWithCode: true,
      grants: [{ grantId: "g-1", role: "viewer", siteId: null, readOnly: false }],
    };
    stubApi({
      "GET /v1/sites": () => ({ body: SITES }),
      "GET /v1/people": () => ({ body: { items: [invited], nextCursor: null } }),
      [`POST /v1/invitations/${INVITATION.membershipId}/reissue`]: () => ({
        body: { ...INVITATION, code: undefined, codeWithheld: "used" },
      }),
    });
    renderApp({ path: "/users", me: persona("tenant-admin"), features: productionFeatures });
    await expect.element(page.getByText("Expired")).toBeVisible();
    await page.getByRole("button", { name: "Actions for Ana Invitee" }).click();
    await page.getByRole("menuitem", { name: "Reissue invitation" }).click();
    await expect
      .element(page.getByText("This person already chose a password", { exact: false }))
      .toBeVisible();
  });
});
