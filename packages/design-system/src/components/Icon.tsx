import type { LucideIcon } from "lucide-react";

export interface IconProps {
  /** A Lucide icon component. Status icons are reserved for their states (§20.4). */
  icon: LucideIcon;
  /** 16 px inline, 20 px in navigation (CLAUDE.md §20.5). */
  size?: 16 | 20;
  /** Accessible name; without it the icon is decorative and hidden from assistive technology. */
  label?: string;
}

/** A Lucide icon at the design system's size and stroke, coloured by currentColor. */
export function Icon({ icon: Glyph, size = 16, label }: IconProps) {
  return label === undefined ? (
    <Glyph size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" />
  ) : (
    <Glyph size={size} strokeWidth={1.75} role="img" aria-label={label} />
  );
}
