import { Button, Icon, type ButtonProps } from "@humanagi/design-system";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { PageHeading } from "./PageHeading";

export interface FullPageStateProps {
  icon: LucideIcon;
  title: string;
  /** Body text, and an optional Notice. */
  children?: ReactNode;
  /** Up to three actions; the first is the primary one. */
  actions: ButtonProps[];
  /** Below the actions (the dev Signed out page puts the persona list here). */
  extra?: ReactNode;
}

/**
 * A page drawn without the SideNav, for the states where there is nothing to
 * navigate (F-02, Technical Plan §2). Not EmptyState: its title is not a
 * heading and it allows one action.
 */
export function FullPageState({ icon, title, children, actions, extra }: FullPageStateProps) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-hf-canvas p-8 text-hf-primary">
      <div className="flex w-full max-w-lg flex-col gap-4">
        <span className="text-hf-secondary">
          <Icon icon={icon} size={20} />
        </span>
        <PageHeading>{title}</PageHeading>
        {children}
        <div className="flex flex-wrap gap-3">
          {actions.slice(0, 3).map((action, index) => (
            <Button key={index} {...action} />
          ))}
        </div>
        {extra}
      </div>
    </main>
  );
}
