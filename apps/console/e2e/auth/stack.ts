// Synthetic test data (CLAUDE.md §5.2): people and tenants under example.test; not real data.
/**
 * Helpers for the end-to-end tests against the dev stack (F-04, Technical
 * Plan §14; plan item 31): the bootstrap commands, Keycloak's pages driven as
 * a person would, and the people the global setup created.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { base32Decode, stepOf, totp } from "./totp";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "../../../..");
/** Browser states and the people's throwaway credentials; git-ignored. */
export const AUTH_DIR = join(HERE, "../.auth");
const PEOPLE_FILE = join(AUTH_DIR, "people.json");

export interface Person {
  email: string;
  password: string;
  /** Base32, as Keycloak showed it in manual mode. */
  totpSecret: string;
  /** The last TOTP step used: Keycloak refuses a code twice in one step. */
  lastStep: number;
}

export interface People {
  superAdmin: Person;
  tenantAdmin: Person;
  /** A member of the tenant's organization whose membership is suspended. */
  suspended: Person;
  /** F-13: a site manager of the tenant's site "Maps e2e" only. */
  siteManager: Person;
  /** F-13: the site the site manager manages. */
  mapsSite: string;
  alias: string;
  /** The tenant's email domain for this run (F-39 D6: one tenant per domain). */
  domain: string;
}

export const statePath = (name: "superAdmin" | "tenantAdmin" | "siteManager"): string =>
  join(AUTH_DIR, `${name}.json`);

export function readPeople(): People {
  return JSON.parse(readFileSync(PEOPLE_FILE, "utf8")) as People;
}

export function writePeople(people: People): void {
  mkdirSync(AUTH_DIR, { recursive: true });
  writeFileSync(PEOPLE_FILE, JSON.stringify(people, null, 2), { mode: 0o600 });
}

/**
 * What a bootstrap command printed with `--json`. `code` is null for a tenant
 * admin who already had an account (F-39 D4).
 */
export interface Issued {
  email: string;
  link: string;
  code: string | null;
}

/** Runs a bootstrap command (`pnpm <script> … --json`) and returns what it issued. */
export function bootstrap(script: string, args: string[]): Issued {
  const out = execFileSync("pnpm", ["-s", script, ...args, "--json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const line = out.trim().split("\n").pop() ?? "";
  return JSON.parse(line) as Issued;
}

/** One SQL statement as the database superuser, inside the postgres container (dev stack only). */
export function sql(statement: string): void {
  execFileSync(
    "docker",
    [
      "compose",
      "--project-directory",
      "deploy/compose",
      "-f",
      "deploy/compose/docker-compose.yml",
      "-f",
      "deploy/compose/docker-compose.dev.yml",
      "exec",
      "-T",
      "postgres",
      "sh",
      "-c",
      `psql -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB" -Atc "${statement.replace(/"/g, '\\"')}"`,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"] },
  );
}

/** A fresh TOTP code: waits for a step this person has not used yet. */
export async function freshOtp(person: Person): Promise<string> {
  while (stepOf() <= person.lastStep) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  person.lastStep = stepOf();
  return totp(base32Decode(person.totpSecret));
}

/** The Keycloak pages a sign-in went through, in order. */
export type KeycloakStep = "username" | "password" | "otp" | "otp-setup" | "new-password";

const ANY_STEP = "#username, #password, #otp, #mode-manual, #kc-totp-secret-key, #password-new";

async function nextStep(page: Page): Promise<KeycloakStep | "done"> {
  for (;;) {
    if (!new URL(page.url()).pathname.startsWith("/auth/")) return "done";
    const visible = async (sel: string) =>
      page
        .locator(sel)
        .isVisible()
        .catch(() => false);
    if (await visible("#password-new")) return "new-password";
    if ((await visible("#mode-manual")) || (await visible("#kc-totp-secret-key")))
      return "otp-setup";
    if (await visible("#otp")) return "otp";
    if (await visible("#password")) return "password";
    if (await visible("#username")) return "username";
    await Promise.race([
      page.locator(ANY_STEP).first().waitFor({ timeout: 15_000 }),
      page.waitForURL((u) => !u.pathname.startsWith("/auth/"), { timeout: 15_000 }),
    ]);
  }
}

/**
 * Signs in on Keycloak's pages from wherever the browser is now, until it
 * leaves Keycloak. A first sign-in uses `code` (the one-time code), sets up
 * the authenticator (recording its secret) and sets `newPassword`.
 */
export async function completeKeycloakSignIn(
  page: Page,
  person: Person,
  first?: { code: string; newPassword: string },
): Promise<KeycloakStep[]> {
  const steps: KeycloakStep[] = [];
  for (let i = 0; i < 10; i += 1) {
    const step = await nextStep(page);
    if (step === "done") return steps;
    steps.push(step);
    switch (step) {
      case "username":
        await page.fill("#username", person.email);
        await page.click("#kc-login");
        break;
      case "password":
        if (
          await page
            .locator("#username")
            .isVisible()
            .catch(() => false)
        ) {
          await page.fill("#username", person.email);
        }
        await page.fill("#password", first?.code ?? person.password);
        await page.click("#kc-login");
        break;
      case "otp":
        await page.fill("#otp", await freshOtp(person));
        await page.click("#kc-login");
        break;
      case "otp-setup": {
        // "Unable to scan?" reloads the page in manual mode, which shows the secret.
        const secret = page.locator("#kc-totp-secret-key");
        for (let attempt = 0; !(await secret.isVisible().catch(() => false)); attempt += 1) {
          if (attempt === 3) {
            const text = (await page.locator("main, body").first().innerText()).slice(0, 400);
            throw new Error(`Keycloak did not show the authenticator secret: ${text}`);
          }
          await page
            .locator("#mode-manual")
            .click({ timeout: 5_000 })
            .catch(() => undefined);
          await secret.waitFor({ timeout: 5_000 }).catch(() => undefined);
        }
        person.totpSecret = ((await secret.textContent()) ?? "").trim();
        await page.fill("#totp", await freshOtp(person));
        await page.fill("#userLabel", "e2e");
        await page.click("#saveTOTPBtn");
        break;
      }
      case "new-password":
        if (first === undefined)
          throw new Error("Keycloak asked for a new password on a later sign-in");
        person.password = first.newPassword;
        await page.fill("#password-new", first.newPassword);
        await page.fill("#password-confirm", first.newPassword);
        await page.locator("button[type=submit], input[type=submit]").first().click();
        break;
    }
    // Let the submitted form navigate before reading the next page.
    await page.waitForLoadState("domcontentloaded");
  }
  throw new Error(`sign-in did not leave Keycloak: ${steps.join(" → ")}`);
}
