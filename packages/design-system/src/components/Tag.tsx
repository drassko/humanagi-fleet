import { ClockAlert, Mail, UserCheck, UserX, type LucideIcon } from "lucide-react";
import { Icon } from "./Icon";

export type AccountState = "invited" | "active" | "suspended" | "expired";

export interface TagProps {
  state: AccountState;
}

const TAGS: Record<AccountState, { icon: LucideIcon; word: string }> = {
  invited: { icon: Mail, word: "Invited" },
  active: { icon: UserCheck, word: "Active" },
  suspended: { icon: UserX, word: "Suspended" },
  expired: { icon: ClockAlert, word: "Expired" },
};

/** An account state. Neutral: status and severity colours are reserved (rule 22), so Suspended is not red. */
export function Tag({ state }: TagProps) {
  const { icon, word } = TAGS[state];
  return (
    <span className="inline-flex h-6 items-center gap-1 rounded-sm border border-hf-subtle bg-hf-raised px-2 text-small font-medium whitespace-nowrap text-hf-primary">
      <span className="text-hf-secondary">
        <Icon icon={icon} />
      </span>
      {word}
    </span>
  );
}
