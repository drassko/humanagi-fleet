import * as React from "react";
import { Input as InputPrimitive } from "@base-ui/react/input";
import { cn } from "../../lib/cn";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "h-control-sm w-full min-w-0 rounded-lg border border-hf-control bg-transparent px-3 py-1 text-body transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-body file:font-medium file:text-hf-primary placeholder:text-hf-muted focus-visible:border-hf-focus focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas focus-visible:ring-hf-focus disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-hf-raised disabled:opacity-50 aria-invalid:ring-2 md:text-body",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
