import { LoaderCircle, type LucideIcon } from "lucide-react";
import { useId, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { dangerAction } from "../reserved/tones";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";
import { Button as UiButton } from "./ui/button";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md" | "lg";

interface CommonProps {
  /** Primary: one per view. Danger: destructive admin actions only; stopping a robot uses StopButton. */
  variant?: Variant;
  /** md by default; lg for mission commands and gloved tablet use; sm for dense tables and toolbars. */
  size?: Size;
  /** When set, the button is disabled but stays focusable, and this reason is shown in a tooltip and announced. */
  disabledReason?: string;
  /** Shows a spinner, keeps the label, and blocks activation while an action runs. */
  loading?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
}

export type ButtonProps = CommonProps &
  (
    | { children: ReactNode; icon?: LucideIcon; "aria-label"?: never }
    | { icon: LucideIcon; "aria-label": string; children?: never }
  );

const SHADCN_VARIANT = {
  primary: "default",
  secondary: "secondary",
  ghost: "ghost",
  danger: "destructive",
} as const;

// CLAUDE.md §20.6: Secondary is bg-raised with border-control; Ghost uses text-secondary.
const variantClass: Record<Variant, string> = {
  primary: "",
  secondary: "border-hf-control",
  ghost: "text-hf-secondary",
  danger: cn("bg-transparent", dangerAction),
};

// Control heights and padding on the token grid (§20.3); labels in body-strong.
const sizeClass: Record<Size, string> = {
  sm: "h-control-sm px-3 text-small font-semibold",
  md: "h-control-md px-4 text-body font-semibold",
  lg: "h-control-lg px-6 text-body font-semibold",
};
const iconOnlySizeClass: Record<Size, string> = {
  sm: "size-control-sm px-0",
  md: "size-control-md px-0",
  lg: "size-control-lg px-0",
};

/** A verb in sentence case (CLAUDE.md §20.6). */
export function Button(props: ButtonProps) {
  const {
    variant = "secondary",
    size = "md",
    disabledReason,
    loading = false,
    onClick,
    type = "button",
    icon,
    children,
  } = props;
  const reasonId = useId();
  const blocked = loading || disabledReason !== undefined;
  const iconOnly = children === undefined;

  const button = (
    <UiButton
      type={type}
      variant={SHADCN_VARIANT[variant]}
      disabled={blocked}
      focusableWhenDisabled
      aria-busy={loading || undefined}
      aria-label={props["aria-label"]}
      aria-describedby={disabledReason === undefined ? undefined : reasonId}
      onClick={onClick}
      className={cn(
        "rounded-md aria-disabled:opacity-50",
        variantClass[variant],
        iconOnly ? iconOnlySizeClass[size] : sizeClass[size],
      )}
    >
      {loading ? (
        <span className="animate-spin">
          <Icon icon={LoaderCircle} />
        </span>
      ) : icon !== undefined ? (
        <Icon icon={icon} />
      ) : null}
      {children}
    </UiButton>
  );

  if (disabledReason === undefined) return button;
  return (
    <>
      <Tooltip content={disabledReason}>{button}</Tooltip>
      <span id={reasonId} hidden>
        {disabledReason}
      </span>
    </>
  );
}
