import { Menu as MenuIcon, type LucideIcon } from "lucide-react";
import { isValidElement, useEffect, useState, type ReactNode } from "react";
import { cn } from "../lib/cn";
import { useMediaQuery } from "../lib/use-media-query";
import { alarmBadge } from "../reserved/tones";
import { Icon } from "./Icon";
import { Tooltip } from "./Tooltip";
import { Button as UiButton } from "./ui/button";
import { Separator } from "./ui/separator";

export interface NavItem {
  id: string;
  label: string;
  icon: LucideIcon;
  href: string;
  /** The unacknowledged alarm count on Alarms (§20.5); shown in sev-alarm. */
  badge?: number;
}

export interface SideNavProps {
  /** Items the user's role cannot use are left out, not disabled (CLAUDE.md §6). */
  items: NavItem[];
  /** Items not in a group come first, without a heading. */
  groups?: { id: string; label: string; itemIds: string[] }[];
  currentId: string;
  collapsed: boolean;
  onCollapsedChange: (collapsed: boolean) => void;
  /** The tenant and site switcher. */
  header?: ReactNode;
  /** Renders each link; the console passes its router's Link. A plain <a> by default. */
  renderLink?: (props: {
    href: string;
    className: string;
    "aria-current"?: "page";
    children: ReactNode;
  }) => ReactNode;
}

const plainLink: NonNullable<SideNavProps["renderLink"]> = ({ children, ...props }) => (
  <a {...props}>{children}</a>
);

/** Below this width the nav stacks above the content (CLAUDE.md §20.5, SideNav.md). */
export const NARROW_QUERY = "(max-width: 767px)";

/**
 * The main navigation: 232 px, collapsible to a 64 px icon rail (SideNav.md).
 * Below 768 px it stacks above the content at full width, labels always shown,
 * and the burger button folds it to its header row. It starts folded and folds
 * again when the current page changes; that state is its own and never calls
 * onCollapsedChange, so the desktop rail setting is untouched.
 */
export function SideNav({
  items,
  groups = [],
  currentId,
  collapsed,
  onCollapsedChange,
  header,
  renderLink = plainLink,
}: SideNavProps) {
  const narrow = useMediaQuery(NARROW_QUERY);
  const [folded, setFolded] = useState(true);
  useEffect(() => {
    setFolded(true);
  }, [currentId, narrow]);
  // The rail (icons only, tooltips) applies only on wide screens.
  const rail = collapsed && !narrow;
  const expanded = narrow ? !folded : !collapsed;

  const grouped = new Set(groups.flatMap((group) => group.itemIds));
  const byId = new Map(items.map((item) => [item.id, item]));

  const renderItem = (item: NavItem) => {
    const current = item.id === currentId;
    const link = renderLink({
      href: item.href,
      className: cn(
        "relative flex h-control-md items-center gap-3 rounded-md px-3 font-medium text-hf-secondary outline-none hover:bg-hf-raised hover:text-hf-primary focus-visible:ring-2 focus-visible:ring-hf-focus focus-visible:ring-offset-2 focus-visible:ring-offset-hf-canvas",
        current && "bg-hf-accent-soft text-hf-primary hover:bg-hf-accent-soft",
        rail && "justify-center px-0",
      ),
      ...(current ? { "aria-current": "page" as const } : {}),
      children: (
        <>
          <span className={current ? "text-hf-accent" : undefined}>
            <Icon icon={item.icon} size={20} />
          </span>
          <span className={rail ? "sr-only" : "truncate"}>{item.label}</span>
          {item.badge === undefined || item.badge === 0 ? null : (
            <span
              className={cn(
                "rounded-full px-2 font-data text-small",
                alarmBadge,
                rail ? "absolute top-0 right-1 px-1" : "ml-auto",
              )}
            >
              {item.badge}
            </span>
          )}
        </>
      ),
    });
    return (
      <li key={item.id}>
        {rail && isValidElement(link) ? <Tooltip content={item.label}>{link}</Tooltip> : link}
      </li>
    );
  };

  const ungrouped = items.filter((item) => !grouped.has(item.id));
  return (
    <nav
      aria-label="Main"
      className={cn(
        "flex h-full flex-col gap-2 border-r border-hf-subtle bg-hf-surface p-3 text-body",
        narrow ? "w-full border-r-0 border-b" : collapsed ? "w-nav-collapsed" : "w-nav",
      )}
    >
      <div className={cn("flex items-center gap-2", rail && "justify-center")}>
        <UiButton
          variant="ghost"
          size="icon"
          aria-label={expanded ? "Collapse menu" : "Expand menu"}
          aria-expanded={expanded}
          onClick={() => (narrow ? setFolded(!folded) : onCollapsedChange(!collapsed))}
          className="size-control-md rounded-md text-hf-secondary"
        >
          <Icon icon={MenuIcon} size={20} />
        </UiButton>
        {rail ? null : header}
      </div>
      {narrow && folded ? null : (
        <>
          <ul className="flex flex-col gap-1">{ungrouped.map(renderItem)}</ul>
          {groups.map((group) => (
            <div key={group.id} className="flex flex-col gap-1">
              {rail ? (
                <Separator className="my-2 bg-hf-subtle" />
              ) : (
                <h2 className="px-3 pt-3 pb-1 text-label text-hf-secondary">{group.label}</h2>
              )}
              <ul className="flex flex-col gap-1">
                {group.itemIds.flatMap((id) => {
                  const item = byId.get(id);
                  return item === undefined ? [] : [renderItem(item)];
                })}
              </ul>
            </div>
          ))}
        </>
      )}
    </nav>
  );
}
