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
import { addSite, invite } from "./invite";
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
    `admin-${run}@${run}.stack.example.test`,
    "--admin-first-name",
    "Stack",
    "--admin-last-name",
    "Admin",
    "--email-domains",
    `${run}.stack.example.test`,
  ]);
  // A third person: the admin of a second tenant, whose membership is
  // suspended after the first sign-in, so the next one ends in no_membership.
  const other = bootstrap("tenant:create", [
    "--name",
    `E2e Plant ${run} B`,
    "--alias",
    `${alias}-b`,
    "--admin-email",
    `suspended-${run}@${run}-b.stack.example.test`,
    "--admin-first-name",
    "Stack",
    "--admin-last-name",
    "Suspended",
    "--email-domains",
    `${run}-b.stack.example.test`,
  ]);

  const browser = await chromium.launch();
  // Each tenant has its own domains, per run: a domain belongs to one tenant
  // (F-39 D6), and the setup reruns on an existing stack. The tenant admins
  // are invited until the first sign-in below activates them (F-31 §7).
  const signInFirst = async (issued: Issued, save?: string): Promise<Person> => {
    if (issued.code === null) throw new Error(`No code was issued for ${issued.email}`);
    const context = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false,
    });
    const page = await context.newPage();
    const person = blank(issued.email);
    await page.goto(issued.link);
    const code = issued.code;
    await completeKeycloakSignIn(page, person, { code, newPassword: newPassword() });
    await page.getByRole("heading", { level: 1 }).waitFor();
    if (save !== undefined) await context.storageState({ path: save });
    await context.close();
    return person;
  };

  try {
    const superAdmin = await signInFirst(sa, statePath("superAdmin"));
    const tenantAdmin = await signInFirst(ta, statePath("tenantAdmin"));
    // F-13: the tenant admin creates the site "Maps e2e" and invites a site
    // manager on it, whose first sign-in is saved for the Maps spec.
    const mapsSite = `Maps e2e ${run}`;
    const adminContext = await browser.newContext({
      baseURL,
      ignoreHTTPSErrors: use.ignoreHTTPSErrors ?? false,
      storageState: statePath("tenantAdmin"),
    });
    const adminPage = await adminContext.newPage();
    await adminPage.goto("/sites");
    await addSite(adminPage, mapsSite);
    await adminPage.goto("/users");
    const managerEmail = `maps-manager-${run}@${run}.stack.example.test`;
    const managerIssued = await invite(adminPage, {
      email: managerEmail,
      first: "Mara",
      last: `Maps ${run}`,
      role: "Site manager",
      site: mapsSite,
    });
    await adminContext.close();
    const siteManager = await signInFirst(
      { email: managerEmail, link: managerIssued.link, code: managerIssued.code },
      statePath("siteManager"),
    );
    const suspended = await signInFirst(other);
    // The last-admin trigger (F-31) keeps a tenant from losing its only active
    // admin, so a synthetic keeper admin is added in the same transaction first.
    const who = `(SELECT id FROM app.persons WHERE email = '${suspended.email}')`;
    sql(
      [
        `WITH t AS (SELECT tenant_id AS id FROM app.memberships WHERE person_id = ${who}),`,
        "p AS (INSERT INTO app.persons (keycloak_subject, display_name)",
        "  VALUES ('stack-keeper-' || gen_random_uuid(), 'Stack keeper (synthetic)') RETURNING id),",
        "m AS (INSERT INTO app.memberships (tenant_id, person_id) SELECT t.id, p.id FROM t, p",
        "  RETURNING tenant_id, person_id)",
        "INSERT INTO app.role_grants (tenant_id, person_id, role)",
        "  SELECT tenant_id, person_id, 'tenant_admin' FROM m;",
        `UPDATE app.memberships SET status = 'suspended' WHERE person_id = ${who};`,
      ].join(" "),
    );
    writePeople({
      superAdmin,
      tenantAdmin,
      suspended,
      siteManager,
      mapsSite,
      alias,
      domain: `${run}.stack.example.test`,
    });
  } finally {
    await browser.close();
  }
}
