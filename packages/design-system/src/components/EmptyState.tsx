import type { LucideIcon } from "lucide-react";
import { cn } from "../lib/cn";
import { Button, type ButtonProps } from "./Button";
import { Icon } from "./Icon";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty";

export interface EmptyStateProps {
  icon: LucideIcon;
  /** What is empty: "No users yet". */
  title: string;
  /** Why, or what to do: "Invite people to give them access to this tenant." */
  description?: string;
  /** At most one action. */
  action?: ButtonProps;
  /** Layout only. */
  className?: string;
}

/** Shown in place of an empty list or table. */
export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
  return (
    <Empty className={cn("gap-4 p-8", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon" className="bg-hf-raised text-hf-secondary">
          <Icon icon={icon} size={20} />
        </EmptyMedia>
        <EmptyTitle className="text-h3 text-hf-primary">{title}</EmptyTitle>
        {description === undefined ? null : (
          <EmptyDescription className="text-hf-secondary">{description}</EmptyDescription>
        )}
      </EmptyHeader>
      {action === undefined ? null : (
        <EmptyContent>
          <Button {...action} />
        </EmptyContent>
      )}
    </Empty>
  );
}
