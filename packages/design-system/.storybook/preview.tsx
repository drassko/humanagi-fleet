import { CSPProvider } from "@base-ui/react/csp-provider";
import type { Decorator, Preview } from "@storybook/react-vite";
import "../src/styles/theme.css";

type Theme = "dark" | "light";

/** Sets data-theme on <html> (themes are never mixed, rule 23) and renders the story on the canvas. */
const withTheme: Decorator = (Story, context) => {
  const theme = (context.globals.theme as Theme | undefined) ?? "dark";
  document.documentElement.dataset.theme = theme;
  // As in the console: Base UI's <style> elements are off; base-ui.css carries the rule (F-02).
  return (
    <CSPProvider disableStyleElements>
      <div className="bg-hf-canvas p-8 text-hf-primary">
        <Story />
      </div>
    </CSPProvider>
  );
};

const preview: Preview = {
  globalTypes: {
    theme: {
      description: "Theme",
      toolbar: {
        title: "Theme",
        icon: "mirror",
        items: [
          { value: "dark", title: "Dark" },
          { value: "light", title: "Light" },
        ],
        dynamicTitle: true,
      },
    },
  },
  // The Vitest story projects set HF_STORY_THEME to run every story in each theme;
  // in the Storybook UI it is unset and the toolbar starts on dark.
  initialGlobals: { theme: (import.meta.env.HF_STORY_THEME as Theme | undefined) ?? "dark" },
  decorators: [withTheme],
  parameters: {
    // An axe violation fails the story's test (CLAUDE.md §20.9).
    a11y: { test: "error" },
    // A phone width for the stacked SideNav (F-02).
    viewport: {
      options: {
        narrow: {
          name: "Narrow (390 px)",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
  },
};

export default preview;
