import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, waitFor, within } from "storybook/test";
import { CaptureCard } from "./CaptureCard";

// The images are the two committed camera samples (docs/inputs/sensors/visual-samples,
// served at /samples/ by .storybook/main.ts); everything else is synthetic.
const meta = {
  title: "Components/CaptureCard",
  component: CaptureCard,
  decorators: [
    (Story) => (
      <div className="w-72">
        <Story />
      </div>
    ),
  ],
  args: {
    media: { kind: "image", src: "/samples/visual-landscape.jpg", alt: "image at POI-12" },
    poi: "POI-12",
    source: "Visual camera · image",
    receivedAt: "Received 10:42 · 4 min ago",
    analysis: { state: "none" },
  },
} satisfies Meta<typeof CaptureCard>;
export default meta;
type Story = StoryObj<typeof meta>;

export const LandscapeImage: Story = {
  // The sample is served from staticDirs, also offline: the image must decode.
  play: async ({ canvasElement }) => {
    const img = within(canvasElement).getByRole<HTMLImageElement>("img", {
      name: "image at POI-12",
    });
    await waitFor(() => expect(img.complete && img.naturalWidth > 0).toBe(true));
  },
};

export const PortraitImage: Story = {
  args: {
    media: { kind: "image", src: "/samples/visual-portrait.jpg", alt: "image at POI-3" },
    poi: "POI-3",
  },
};

export const FileDownload: Story = {
  args: {
    media: {
      kind: "file",
      href: "/samples/visual-landscape.jpg",
      fileName: "capture-7",
      sizeBytes: 2_400_000,
    },
    source: "Visual camera · capture_files",
  },
};

export const NoPoi: Story = {
  args: {
    media: { kind: "image", src: "/samples/visual-landscape.jpg", alt: "image at no POI" },
    poi: null,
  },
};

export const LongNames: Story = {
  args: {
    poi: "Compressor hall north, pump P-101 bearing housing inspection point",
    source: "Visual camera (synthetic long sensor name) · image",
    receivedAt: "Received 23:59 · 3 days ago",
  },
};

/** F-15b: linked to a platform POI, whose name replaces the robot's text. */
export const LinkedPoi: Story = {
  args: { poi: "asset-01", poiName: "Pump P-101 bearing", poiNote: "ignored when linked" },
  play: async ({ canvasElement }) => {
    const card = within(canvasElement);
    await expect(card.getByRole("heading", { name: "Pump P-101 bearing" })).toBeVisible();
    await expect(card.queryByText("asset-01")).toBeNull();
    await expect(card.queryByText("ignored when linked")).toBeNull();
  },
};

/** F-15b: not linked; the robot's text with the reason beneath it. */
export const UnmatchedPoi: Story = {
  args: { poi: "asset-09", poiNote: "No node in version 4 is named asset-09" },
  play: async ({ canvasElement }) => {
    const card = within(canvasElement);
    await expect(card.getByRole("heading", { name: "asset-09" })).toBeVisible();
    await expect(card.getByText("No node in version 4 is named asset-09")).toBeVisible();
  },
};
