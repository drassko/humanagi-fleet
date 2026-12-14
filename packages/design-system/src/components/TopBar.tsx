import type { ReactNode } from "react";
import { Menu, type MenuItem } from "./Menu";
import { Avatar, AvatarFallback } from "./ui/avatar";

export interface TopBarProps {
  /** Site selector. */
  start?: ReactNode;
  /** Search. */
  center?: ReactNode;
  /** Notifications; the avatar menu follows it. */
  end?: ReactNode;
  /** `email` is null when the person's identity provider supplies none. */
  user: { name: string; email: string | null };
  /** The avatar menu: account actions and the Theme radio group. */
  menuItems: MenuItem[];
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

/** The 56 px bar above every page (CLAUDE.md §20.5). */
export function TopBar({ start, center, end, user, menuItems }: TopBarProps) {
  return (
    <header className="flex h-topbar items-center gap-4 border-b border-hf-subtle bg-hf-surface px-4">
      <div className="flex min-w-0 items-center gap-3">{start}</div>
      <div className="flex min-w-0 flex-1 justify-center">{center}</div>
      <div className="flex items-center gap-2">
        {end}
        <Menu
          // The visible initials start the name (WCAG 2.5.3, label in name).
          label={`${initials(user.name)}, account menu for ${user.name}${user.email === null ? "" : ` (${user.email})`}`}
          items={menuItems}
          trigger={
            <button
              type="button"
              className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-hf-focus focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas"
            >
              <Avatar>
                <AvatarFallback className="text-small font-semibold text-hf-primary">
                  {initials(user.name)}
                </AvatarFallback>
              </Avatar>
            </button>
          }
        />
      </div>
    </header>
  );
}
