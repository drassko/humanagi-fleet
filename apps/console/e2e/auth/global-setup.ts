// Synthetic test data (CLAUDE.md §5.2): people and tenants under example.test; not real data.
/**
 * Global setup for the stack tests (F-04, Technical Plan §14; plan item 31).
 * Runs the bootstrap commands with `--json`, with emails and the alias
 * suffixed by this run's timestamp so it reruns on an existing stack, then
 * signs each person in once through Keycloak's pages (one-time code,
 * authenticator from the manual-mode secret, new password) and saves the
 * browser state for the tests.
 */
import { randomBytes } from "node:crypto";
import { chromium, type FullConfig } from "@playwright/test";
import {
  bootstrap,
  completeKeycloakSignIn,
  sql,
  statePath,
  writePeople,
  type Issued,
  type Person,
} from "./stack";

const newPassword = () => `E2e-${randomBytes(12).toString("base64url")}`;
const blank = (email: string): Person => ({ email, password: "", totpSecret: "", lastStep: 0 });

export default async function globalSetup(config: FullConfig): Promise<void> {
  const use = config.projects[0]?.use ?? {};
  const baseURL = use.baseURL ?? "";
  const run = Date.now().toString(36);
  const alias = `e2e-${run}`;

  const sa = bootstrap("platform:create-super-admin", [
    "--email",
    `super-${run}@stack.example.test`,
    "--first-name",
    "Stack",
    "--last-name",
    "Super",
  ]);
  const ta = bootstrap("tenant:create", [
    "--name",
    `E2e Plant ${run}`,
    "--alias",
    alias,
    "--admin-email",
    `admin-${run}@stack.example.test`,
    "--admin-first-name",
    "Stack",
    "--admin-last-name",
    "Admin",
  ]);
  // A third person: the admin of a second tenant, whose membership is
  // suspended after the first sign-in, so the next one ends in no_membership.
  const other = bootstrap("tenant:create", [
    "--name",
    `E2e Plant ${run} B`,
    "--alias",
    `${alias}-b`,
    "--admin-email",
    `suspended-${run}@stack.example.test`,
    "--admin-first-name",
    "Stack",
    "--admin-last-name",
    "Suspended",
  ]);

  const browser = await chromium.launch();
  const signInFirst = async (issued: Issued, save?: string): Promise<Person> => {
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false,
    });
    const page = await context.newPage();
    const person = blank(issued.email);
    await page.goto(issued.link);
    await completeKeycloakSignIn(page, person, { code: issued.code, newPassword: newPassword() });
    await page.getByRole("heading", { level: 1 }).waitFor();
    if (save !== undefined) await context.storageState({ path: save });
    await context.close();
    return person;
  };

  try {
    const superAdmin = await signInFirst(sa, statePath("superAdmin"));
    const tenantAdmin = await signInFirst(ta, statePath("tenantAdmin"));
    const suspended = await signInFirst(other);
    sql(
      `UPDATE app.memberships SET status = 'suspended' WHERE person_id = (SELECT id FROM app.persons WHERE email = '${suspended.email}')`,
    );
    writePeople({ superAdmin, tenantAdmin, suspended, alias });
  } finally {
    await browser.close();
  }
}
