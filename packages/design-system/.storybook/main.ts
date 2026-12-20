import tailwindcss from "@tailwindcss/vite";
import type { StorybookConfig } from "@storybook/react-vite";

// Storybook 11 (F-01, T3). @tailwindcss/vite is registered here only: the Vitest
// story projects apply this viteFinal too.
const config: StorybookConfig = {
  framework: "@storybook/react-vite",
  stories: ["../src/**/*.stories.tsx"],
  addons: ["@storybook/addon-a11y", "@storybook/addon-vitest"],
  core: { disableTelemetry: true },
  // The committed camera samples (F-12, CLAUDE.md §5.2): CaptureCard's stories
  // load them from /samples/, also offline.
  staticDirs: [{ from: "../../../docs/inputs/sensors/visual-samples/samples", to: "/samples" }],
  viteFinal: (viteConfig) => ({
    ...viteConfig,
    plugins: [...(viteConfig.plugins ?? []), tailwindcss()],
  }),
};

export default config;
