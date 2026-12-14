/**
 * The one seam between production code and dev-only code (F-02, Technical
 * Plan §6). `src/dev/` imports from here, never the reverse, so no production
 * module imports `src/dev/` and the build guard in vite.config.ts holds.
 * Production passes `devHooks: null`.
 */
import type { MenuItem } from "@humanagi/design-system";
import type { ComponentType } from "react";

export interface DevHooks {
  /** Runs on Sign out (clears the chosen persona). */
  onSignOut?(): void;
  /** Extra avatar-menu items; `open` shows the Overlay. */
  menuItems?(open: () => void): MenuItem[];
  /** Rendered by the Shell inside the providers (the persona dialog). */
  Overlay?: ComponentType<{ isOpen: boolean; onOpenChange: (open: boolean) => void }>;
  /** Rendered below Signed out's actions (the persona list). */
  SignedOutExtra?: ComponentType;
}

/** Thrown by the dev source when no persona is chosen; the router sends it to Signed out. */
export class NoPersonaChosen extends Error {
  constructor() {
    super("No dev persona chosen");
    this.name = "NoPersonaChosen";
  }
}
