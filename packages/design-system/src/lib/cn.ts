import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// tailwind-merge must know the theme's names, or it cannot tell a colour
// (text-hf-primary) from a font size (text-body) and drops one of them.
const twMerge = extendTailwindMerge<"text-label">({
  extend: {
    theme: {
      color: [(value: string) => value.startsWith("hf-")],
      text: ["display", "h1", "h2", "h3", "body", "body-strong", "small", "data-xl", "data"],
      radius: ["sm", "md", "lg", "xl"],
      shadow: ["hf-overlay"],
      font: ["ui", "data"],
      spacing: ["control-sm", "control-md", "control-lg", "nav", "nav-collapsed", "topbar"],
    },
    classGroups: {
      "text-label": ["text-label"],
    },
  },
});

/** Joins class names and resolves conflicts between Tailwind utilities. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
