import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SIGN_IN_REFUSALS } from "@humanagi/shared/access";
import { navigation } from "../api";
import { MeLoadError } from "../me";
import { CantLoad, InShellError, NoAccess, REFUSAL_TEXT, SignedOutPage } from "./states";

let root: Root | null = null;
let container: HTMLElement | null = null;

function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  root.render(node);
}

afterEach(() => {
  root?.unmount();
  container?.remove();
  root = null;
  container = null;
});

const ME = {
  person: { id: "p", name: "Nora Nogrants", email: "nora@example.test" },
  platform: { roles: [] },
  tenant: null,
  settings: null,
};

describe("error and access states", () => {
  it("No access names the person, focuses its heading and offers Sign out", async () => {
    const onSignOut = vi.fn();
    render(<NoAccess me={ME} onSignOut={onSignOut} />);
    const heading = page.getByRole("heading", { level: 1, name: "No access" });
    await expect.element(heading).toHaveFocus();
    await expect
      .element(page.getByText("Signed in as Nora Nogrants (nora@example.test)."))
      .toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("Can't load shows the request ID and, for a transient error, a countdown outside the alert", async () => {
    const error = new MeLoadError({
      title: "API unavailable",
      transient: true,
      status: 503,
      requestId: "req-42",
    });
    render(<CantLoad error={error} attempt={() => new Promise(() => {})} onSignOut={() => {}} />);
    await expect.element(page.getByText("API unavailable", { exact: true })).toBeVisible();
    const alert = page.getByRole("alert");
    expect(alert.element().textContent).toContain("req-42");
    const countdown = page.getByText(/Retrying in \d+ s/);
    await expect.element(countdown).toBeVisible();
    expect(alert.element().contains(countdown.element())).toBe(false);
  });

  it("Can't load shows no countdown for an error that is not transient", async () => {
    const error = new MeLoadError({ title: "Forbidden", transient: false, status: 403 });
    render(<CantLoad error={error} attempt={() => Promise.reject(error)} onSignOut={() => {}} />);
    await expect.element(page.getByText("Forbidden", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toMatch(/Retrying in/);
  });

  it("Can't load shows the new result after a failed Retry now", async () => {
    const first = new MeLoadError({ title: "Forbidden", transient: false, status: 403 });
    const second = new MeLoadError({
      title: "Still forbidden",
      transient: false,
      status: 403,
      requestId: "req-2",
    });
    render(<CantLoad error={first} attempt={() => Promise.reject(second)} onSignOut={() => {}} />);
    await page.getByRole("button", { name: "Retry now" }).click();
    await expect.element(page.getByText("Still forbidden", { exact: true })).toBeVisible();
    expect(page.getByRole("alert").element().textContent).toContain("req-2");
  });

  it("the in-shell error explains a page whose code could not load", async () => {
    render(
      <InShellError error={new TypeError("Failed to fetch dynamically imported module: /x.js")} />,
    );
    await expect.element(page.getByText("This page was updated or couldn't load.")).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Reload page" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Go to the landing page" }))
      .toBeVisible();
  });

  it("the in-shell error says something went wrong for any other error", async () => {
    render(<InShellError error={new Error("boom")} />);
    await expect.element(page.getByText("Something went wrong on this page.")).toBeVisible();
  });

  it("Signed out offers Sign in for the loaded tenant and Sign in to the platform", async () => {
    const assign = vi.spyOn(navigation, "assign").mockImplementation(() => undefined);
    render(<SignedOutPage loaded={{ authority: "tenant", tenantId: "t1", alias: "plant" }} />);
    await expect.element(page.getByRole("heading", { name: "You're signed out" })).toHaveFocus();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const url = new URL(assign.mock.calls[0]?.[0] ?? "", "https://x.test");
    expect(url.pathname).toBe("/v1/auth/login");
    expect(url.searchParams.get("intent")).toBe("tenant");
    expect(url.searchParams.get("org")).toBe("plant");
    await expect
      .element(page.getByRole("button", { name: "Sign in to the platform" }))
      .toBeVisible();
    assign.mockRestore();
  });

  it("Signed out for a platform tab offers only the platform sign-in", async () => {
    render(<SignedOutPage loaded={{ authority: "platform" }} />);
    await expect.element(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain("Sign in to the platform");
  });

  it("has a sentence for every refusal code", () => {
    expect(Object.keys(REFUSAL_TEXT).sort()).toEqual([...SIGN_IN_REFUSALS].sort());
  });
});
