/**
 * axe in the console's component tests (F-13 plan P6; CLAUDE.md §20.9): no
 * violation of WCAG 2.1 A and AA in what is rendered, once running animations
 * have finished, in the current theme.
 */
import axe from "axe-core";
import { expect } from "vitest";

export async function expectNoAxeViolations(root: Element = document.body): Promise<void> {
  // A dialog fading in is half-transparent: check what the person sees once it settles.
  await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)));
  const result = await axe.run(root, {
    runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
  });
  const found = result.violations.map(
    (v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join("; ")})`,
  );
  expect(found).toEqual([]);
}
