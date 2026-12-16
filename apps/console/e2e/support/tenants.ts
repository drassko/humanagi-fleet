// Synthetic test data: not real tenants or people (CLAUDE.md §5.2).
/** Stubs for the F-39 tenant routes in the shell's end-to-end tests. */
import type { Page } from "@playwright/test";

export const TENANTS = {
  items: [
    {
      tenantId: "00000000-0000-4000-8000-0000000000a1",
      name: "Alpha Plant",
      alias: "alpha-plant",
      status: "provisioning",
      emailDomains: ["alpha.example.test"],
      createdAt: "2026-12-16T09:30:00.000Z",
      awaitingFirstAdmin: true,
    },
    {
      tenantId: "00000000-0000-4000-8000-0000000000a2",
      name: "Beta Plant",
      alias: "beta-plant",
      status: "active",
      emailDomains: ["beta.example.test"],
      createdAt: "2026-12-15T08:00:00.000Z",
      awaitingFirstAdmin: true,
    },
    {
      tenantId: "00000000-0000-4000-8000-0000000000a3",
      name: "Gamma Plant",
      alias: "gamma-plant",
      status: "suspended",
      emailDomains: ["gamma.example.test"],
      createdAt: "2026-12-14T08:00:00.000Z",
      awaitingFirstAdmin: false,
    },
  ],
};

export const CREATED = {
  tenantId: "00000000-0000-4000-8000-0000000000a9",
  link: "https://console.example.test/v1/auth/login?intent=tenant&org=new-plant&login_hint=ana%40new.example.test&step_up=1",
  code: "CODEABCDEFGHJKLMNPQR",
  invitedUntil: "2026-12-23T10:00:00.000Z",
};

/** Answers the tenant list and a create with 201. */
export async function answerTenantsApi(page: Page): Promise<void> {
  await page.route("**/v1/platform/tenants", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 201, json: CREATED })
      : route.fulfill({ json: TENANTS }),
  );
}
