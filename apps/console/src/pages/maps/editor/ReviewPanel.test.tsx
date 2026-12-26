// Synthetic test data: made-up review ids, robots and changes (CLAUDE.md §5.2).
/**
 * The robot review panel (F-15a plan item 41; design Technical Plan §10): the
 * base line, per-change accept, the conflict choice, a published collision
 * blocking, the one-click dismiss of an unchanged file, and a stale draft
 * answered review-outdated; both themes with axe.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ThemeProvider } from "../../../shell/ThemeProvider";
import { expectNoAxeViolations } from "../../../test/axe";
import { problem, stubApi } from "../../../test/fake-api";
import type { ReviewView } from "./editor-api";
import { ReviewPanel } from "./ReviewPanel";

const SITE = "5a000000-0000-4000-8000-000000000001";
const REVIEW = "7e000000-0000-4000-8000-000000000001";
const ROBOT = "6b000000-0000-4000-8000-000000000001";
const URL_ = `/v1/sites/${SITE}/robot-reviews/${REVIEW}`;

const REVIEWED: ReviewView = {
  id: REVIEW,
  robotId: ROBOT,
  baseVersion: 8,
  baseSource: "stamp",
  baseNote: "This robot's file is from version 6, but it was given version 8 on 2026-12-03.",
  draftRevision: 4,
  changes: [
    { key: "node:12", kind: "moved", before: null, after: null },
    { key: "node:2001", kind: "added", before: null, after: null },
    { key: "edge:12-2001", kind: "added", before: null, after: null },
  ],
  conflicts: [{ key: "node:7", base: {}, robot: {}, draft: {}, reason: "both_changed" }],
  collisions: { draftOnly: [], published: [] },
  outsideWindow: [],
  noChange: false,
  state: "proposed",
};

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount() {
  const onAccepted = vi.fn();
  const onOutline = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <ThemeProvider>
        <QueryClientProvider client={client}>
          <ReviewPanel
            siteId={SITE}
            reviewId={REVIEW}
            robotName={(id) => (id === ROBOT ? "Q-03" : null)}
            flush={() => Promise.resolve()}
            onAccepted={onAccepted}
            onClose={() => undefined}
            onOutline={onOutline}
          />
        </QueryClientProvider>
      </ThemeProvider>,
    );
  });
  return { onAccepted, onOutline };
}

for (const theme of ["dark", "light"] as const) {
  describe(`the robot review panel (${theme})`, () => {
    it("names the base, applies the ticked changes and the conflict choice, and outlines them", async () => {
      document.documentElement.dataset.theme = theme;
      let state: ReviewView = REVIEWED;
      const api = stubApi({
        [`GET ${URL_}`]: () => ({ body: state }),
        [`POST ${URL_}/accept`]: () => {
          state = { ...REVIEWED, state: "accepted" };
          return { body: { draftRevision: 5, renumbered: {} } };
        },
      });
      const { onAccepted, onOutline } = mount();
      await expect
        .element(page.getByRole("heading", { name: "Robot review · Q-03" }))
        .toBeVisible();
      await expect
        .element(
          page.getByText("Compared with version 8, named by the file's stamp", { exact: false }),
        )
        .toBeVisible();
      await expect.element(page.getByText(REVIEWED.baseNote ?? "")).toBeVisible();
      expect(onOutline).toHaveBeenLastCalledWith(
        new Set(["node:12", "node:2001", "edge:12-2001", "node:7"]),
      );
      await expectNoAxeViolations();
      await page.getByRole("checkbox", { name: "Apply Node 2001" }).click();
      await page.getByRole("combobox", { name: "Choice for Node 7" }).click();
      await page.getByRole("option", { name: "Take the robot's" }).click();
      await page.getByRole("button", { name: "Apply 2 changes to the draft" }).click();
      await expect.element(page.getByText("2 changes applied to the draft.")).toBeVisible();
      expect(api.calls.find((c) => c.method === "POST")?.body).toEqual({
        draftRevision: 4,
        accept: ["node:12", "edge:12-2001"],
        choices: { "node:7": "robot" },
      });
      expect(onAccepted).toHaveBeenCalledOnce();
      await expect.element(page.getByText("This review was accepted.")).toBeVisible();
    });

    it("blocks applying while the robot reused a published id", async () => {
      document.documentElement.dataset.theme = theme;
      stubApi({
        [`GET ${URL_}`]: () => ({
          body: { ...REVIEWED, conflicts: [], collisions: { draftOnly: [], published: [2001] } },
        }),
      });
      mount();
      await expect.element(page.getByText("Ids already published")).toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "Apply 3 changes to the draft" }))
        .toHaveAttribute("aria-disabled", "true");
      await expectNoAxeViolations();
    });
  });
}

describe("the robot review panel's other outcomes", () => {
  it("dismisses an unchanged file in one click, confirming the base", async () => {
    let state: ReviewView = {
      ...REVIEWED,
      changes: [],
      conflicts: [],
      noChange: true,
      baseNote: null,
    };
    const api = stubApi({
      [`GET ${URL_}`]: () => ({ body: state }),
      [`POST ${URL_}/dismiss`]: () => {
        state = { ...state, state: "dismissed" };
        return { body: { state: "dismissed", noChange: true } };
      },
    });
    mount();
    await page.getByRole("button", { name: "Confirm Q-03 holds version 8" }).click();
    await expect.element(page.getByText("Recorded that Q-03 holds version 8.")).toBeVisible();
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/dismiss"))).toBe(true);
  });

  it("re-reads the review when the draft changed since (review-outdated)", async () => {
    let reads = 0;
    stubApi({
      [`GET ${URL_}`]: () => {
        reads += 1;
        return { body: { ...REVIEWED, conflicts: [] } };
      },
      [`POST ${URL_}/accept`]: () => problem("review-outdated", 409),
    });
    mount();
    await page.getByRole("button", { name: "Apply 3 changes to the draft" }).click();
    await expect
      .element(page.getByText("The draft changed since this review was read.", { exact: false }))
      .toBeVisible();
    expect(reads).toBe(2);
  });
});
