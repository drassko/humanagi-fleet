import type { ReactNode } from "react";
import { cn } from "../lib/cn";
import {
  Dialog as UiDialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Object first, sentence case: "Invite a person". */
  title: string;
  description?: string;
  children: ReactNode;
  /** The actions, primary last: usually Cancel and one primary Button. */
  footer: ReactNode;
  /** When false, Esc and a click outside do not close it (a form with unsaved input). */
  dismissible?: boolean;
  /** Layout only (width). */
  className?: string;
}

/** A modal dialog: focus is trapped inside and returns to the opener on close. */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  dismissible = true,
  className,
}: DialogProps) {
  return (
    <UiDialog
      open={open}
      onOpenChange={(next, details) => {
        if (
          !next &&
          !dismissible &&
          (details.reason === "escape-key" || details.reason === "outside-press")
        )
          return;
        onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={dismissible}
        className={cn(
          "gap-4 rounded-xl bg-hf-overlay p-6 shadow-hf-overlay sm:max-w-lg",
          className,
        )}
      >
        <DialogHeader>
          <DialogTitle className="text-h2 text-hf-primary">{title}</DialogTitle>
          {description === undefined ? null : (
            <DialogDescription className="text-hf-secondary">{description}</DialogDescription>
          )}
        </DialogHeader>
        {children}
        <DialogFooter className="gap-2">{footer}</DialogFooter>
      </DialogContent>
    </UiDialog>
  );
}
