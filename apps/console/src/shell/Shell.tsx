import { SideNav, TopBar, type MenuItem } from "@humanagi/design-system";
import { Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import type { DevHooks } from "./dev-hooks";
import type { FeatureDescriptor } from "./feature";
import { navFor, useMe } from "./registry";
import { readSettings, writeSettings } from "./settings";
import { useTheme } from "./ThemeProvider";

export interface ShellProps {
  features: readonly FeatureDescriptor[];
  devHooks: DevHooks | null;
  onSignOut: () => void;
}

/** Set once, when the shell first draws; the first-load test reads it (Technical Plan §10). */
export const SHELL_READY_MARK = "hf:shell-ready";

/** The app frame: SideNav, TopBar and the page (F-02, Technical Plan §4). */
export function DefaultShell({ features, devHooks, onSignOut }: ShellProps) {
  const me = useMe();
  const router = useRouter();
  const { theme, setTheme } = useTheme();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [collapsed, setCollapsed] = useState(() => readSettings().navCollapsed);
  const [overlayOpen, setOverlayOpen] = useState(false);

  const { items, groups } = navFor(features, me);
  const currentId =
    items.find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`))?.id ?? "";

  // A refreshed `me` (new grants, a persona switch) runs every route's gate again.
  const previousMe = useRef(me);
  useEffect(() => {
    if (previousMe.current !== me) {
      previousMe.current = me;
      void router.invalidate();
    }
  }, [me, router]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (performance.getEntriesByName(SHELL_READY_MARK).length === 0) {
        performance.mark(SHELL_READY_MARK);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  const menuItems: MenuItem[] = [
    {
      type: "radio",
      id: "theme",
      label: "Theme",
      options: [
        { value: "dark", label: "Dark" },
        { value: "light", label: "Light" },
      ],
      value: theme,
      onValueChange: (value) => setTheme(value === "light" ? "light" : "dark"),
    },
    ...(devHooks?.menuItems?.(() => setOverlayOpen(true)) ?? []),
    { type: "action", id: "sign-out", label: "Sign out", onSelect: onSignOut },
  ];
  const Overlay = devHooks?.Overlay;

  return (
    <div className="flex min-h-screen flex-wrap bg-hf-canvas text-hf-primary max-md:flex-col">
      {/* A stretched flex item gives SideNav's h-full a height to fill. Below md the
          frame is a column: the stacked nav on top, the page below it. */}
      <div className="flex">
        <SideNav
          items={items}
          groups={groups}
          currentId={currentId}
          collapsed={collapsed}
          onCollapsedChange={(next) => {
            setCollapsed(next);
            writeSettings({ navCollapsed: next });
          }}
          renderLink={({ href, children, ...rest }) => (
            <Link to={href} {...rest}>
              {children}
            </Link>
          )}
        />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          start={<span className="text-body-strong text-hf-primary">HumanAGI Fleet</span>}
          user={me.person}
          menuItems={menuItems}
        />
        <main className="min-w-0 flex-1 overflow-auto p-8">
          <Outlet />
        </main>
      </div>
      {Overlay === undefined ? null : (
        <Overlay isOpen={overlayOpen} onOpenChange={setOverlayOpen} />
      )}
    </div>
  );
}
