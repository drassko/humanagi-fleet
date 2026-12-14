/**
 * Base UI drift test (F-02, Technical Plan §7). The console turns off Base UI's
 * <style> elements (CSPProvider disableStyleElements) and carries their rules
 * in base-ui.css. This renders the components that inject them, without the
 * provider, and fails when a rule is missing from base-ui.css.
 */
import { ScrollArea } from "@base-ui/react/scroll-area";
import { Select } from "@base-ui/react/select";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import baseUiCss from "./base-ui.css?raw";

let root: Root | null = null;
afterEach(() => {
  root?.unmount();
  root = null;
});

/** Each `selector{declarations}` rule, whitespace removed and the last ; dropped. */
function rules(css: string): string[] {
  return (
    css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\s+/g, "")
      .match(/[^{}]+\{[^{}]*\}/g) ?? []
  ).map((rule) => rule.replace(/;\}/, "}"));
}

function injectedRules(): string[] {
  // React 19 hoists Base UI's <style href precedence="base-ui:…"> into <head>.
  return [...document.querySelectorAll('style[data-precedence^="base-ui"]')]
    .map((style) => style.textContent ?? "")
    .flatMap(rules);
}

it("base-ui.css carries every rule Base UI injects", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  root.render(
    <>
      <ScrollArea.Root>
        <ScrollArea.Viewport>
          <p>content</p>
        </ScrollArea.Viewport>
      </ScrollArea.Root>
      <Select.Root defaultOpen items={[{ value: "a", label: "A" }]}>
        <Select.Trigger>
          <Select.Value />
        </Select.Trigger>
        <Select.Portal>
          <Select.Positioner>
            <Select.Popup>
              <Select.Item value="a">A</Select.Item>
            </Select.Popup>
          </Select.Positioner>
        </Select.Portal>
      </Select.Root>
    </>,
  );
  await expect.poll(() => injectedRules().length).toBeGreaterThan(0);

  const ours = new Set(rules(baseUiCss));
  const missing = injectedRules().filter((rule) => !ours.has(rule));
  expect(
    missing,
    "Base UI injects rules base-ui.css lacks: re-sync base-ui.css after a Base UI upgrade",
  ).toEqual([]);
});
