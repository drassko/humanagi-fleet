import { useState } from "react";
import { Button } from "./Button";
import { Notice } from "./Notice";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Object first, as a question: "Suspend Ana Petrova?" */
  title: string;
  /** One sentence on what happens. */
  consequence: string;
  /** A verb naming the object: "Suspend Ana". */
  confirmLabel: string;
  /** `danger` for actions that remove access or data. */
  tone?: "default" | "danger";
  /** May return a promise: the button shows loading; a rejection keeps the dialog open with an error Notice. */
  onConfirm: () => void | Promise<void>;
}

/** Asks before a consequential action. Cancel comes first and takes the initial focus. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  consequence,
  confirmLabel,
  tone = "default",
  onConfirm,
}: ConfirmDialogProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const close = () => {
    setFailure(null);
    onOpenChange(false);
  };
  const confirm = async () => {
    setFailure(null);
    setPending(true);
    try {
      await onConfirm();
      setPending(false);
      onOpenChange(false);
    } catch (error) {
      setPending(false);
      setFailure(error instanceof Error ? error.message : "Try again in a moment.");
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (next) onOpenChange(true);
        else close();
      }}
    >
      <AlertDialogContent className="gap-4 rounded-xl bg-hf-overlay p-6 shadow-hf-overlay sm:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-h2 text-hf-primary">{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-hf-secondary">
            {consequence}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {failure === null ? null : (
          <Notice tone="error" title={`${confirmLabel} did not complete`}>
            {failure}
          </Notice>
        )}
        <AlertDialogFooter className="gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button
            variant={tone === "danger" ? "danger" : "primary"}
            loading={pending}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
