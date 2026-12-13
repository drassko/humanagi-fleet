import { Ellipsis } from "lucide-react";
import type { ReactElement } from "react";
import { cn } from "../lib/cn";
import { dangerMenuItem } from "../reserved/tones";
import { Icon } from "./Icon";
import type { Option } from "./Select";
import { Button as UiButton } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

export type MenuItem =
  | { type: "action"; id: string; label: string; onSelect: () => void; tone?: "default" | "danger" }
  | {
      type: "radio";
      id: string;
      label: string;
      options: Option[];
      value: string;
      onValueChange: (value: string) => void;
    };

export interface MenuProps {
  /** The trigger's accessible name: "Actions for Ana Petrova". */
  label: string;
  items: MenuItem[];
  /** A custom trigger element (for example the avatar); by default an icon-only ghost button. */
  trigger?: ReactElement;
}

/** A menu button (WAI-ARIA pattern): row actions and the account menu. */
export function Menu({ label, items, trigger }: MenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        render={
          trigger ?? (
            <UiButton
              variant="ghost"
              size="icon"
              className="size-control-sm rounded-md text-hf-secondary"
            />
          )
        }
      >
        {trigger === undefined ? <Icon icon={Ellipsis} /> : null}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48 bg-hf-overlay shadow-hf-overlay">
        {items.map((item, index) =>
          item.type === "action" ? (
            <DropdownMenuItem
              key={item.id}
              onClick={item.onSelect}
              className={cn("text-hf-primary", item.tone === "danger" && dangerMenuItem)}
            >
              {item.label}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuGroup key={item.id}>
              {index > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuLabel className="text-label text-hf-secondary">
                {item.label}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={item.value}
                onValueChange={(next: string) => item.onValueChange(next)}
              >
                {item.options.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    className="text-hf-primary"
                  >
                    {option.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
