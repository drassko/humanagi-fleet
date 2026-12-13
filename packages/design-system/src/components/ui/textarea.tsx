import * as React from "react";
import { cn } from "../../lib/cn";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-lg border border-hf-control bg-transparent px-3 py-2 text-body transition-colors outline-none placeholder:text-hf-muted focus-visible:border-hf-focus focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas focus-visible:ring-hf-focus disabled:cursor-not-allowed disabled:bg-hf-raised disabled:opacity-50 aria-invalid:ring-2 md:text-body",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
