import type { ReactElement } from "react";
import { Tooltip as TooltipRoot, TooltipContent, TooltipTrigger } from "./ui/tooltip";

export interface TooltipProps {
  /** Short text; a tooltip never holds the only copy of essential information, except a disabled button's reason (Tooltip.md). */
  content: string;
  /** The element the tooltip describes. */
  children: ReactElement;
}

/** Opens on hover and keyboard focus, closes on Esc (Base UI). */
export function Tooltip({ content, children }: TooltipProps) {
  return (
    <TooltipRoot>
      <TooltipTrigger render={children} />
      <TooltipContent>{content}</TooltipContent>
    </TooltipRoot>
  );
}
