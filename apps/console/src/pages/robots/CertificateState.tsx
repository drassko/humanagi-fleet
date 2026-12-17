import { Icon } from "@humanagi/design-system";
import {
  BadgeCheck,
  Ban,
  CircleDashed,
  ClockAlert,
  KeyRound,
  Archive,
  CalendarClock,
  type LucideIcon,
} from "lucide-react";
import type { CertificateState as State } from "./robots-api";

const DAY_MS = 86_400_000;

const WORDS: Record<State, { icon: LucideIcon; word: string }> = {
  not_enrolled: { icon: CircleDashed, word: "Not enrolled" },
  token_issued: { icon: KeyRound, word: "Token issued" },
  valid: { icon: BadgeCheck, word: "Valid" },
  expired: { icon: ClockAlert, word: "Expired" },
  revoked: { icon: Ban, word: "Revoked" },
  retired: { icon: Archive, word: "Retired" },
};

/** Days until `notAfter`, rounded down; null when there is none. */
export function daysLeft(notAfter: string | null, now: Date): number | null {
  if (notAfter === null) return null;
  return Math.floor((new Date(notAfter).getTime() - now.getTime()) / DAY_MS);
}

/**
 * A robot's certificate state (F-07, Technical Plan §10): a neutral label with
 * an icon and words, never the robot status chip or a reserved status or
 * severity colour (rules 21 and 22). A valid certificate within 30 days of its
 * end says so, with the date.
 */
export function CertificateState({
  state,
  notAfter,
  now = new Date(),
}: {
  state: State;
  notAfter: string | null;
  now?: Date;
}) {
  const left = state === "valid" ? daysLeft(notAfter, now) : null;
  const expiring = left !== null && left <= 30;
  const { icon, word } = expiring
    ? { icon: CalendarClock, word: left <= 0 ? "Expires today" : `Expires in ${left} days` }
    : WORDS[state];
  const until = state === "valid" && notAfter !== null ? ` · until ${notAfter.slice(0, 10)}` : "";
  return (
    <span className="inline-flex h-6 items-center gap-1 rounded-sm border border-hf-subtle bg-hf-raised px-2 text-small font-medium whitespace-nowrap text-hf-primary">
      <span className="text-hf-secondary">
        <Icon icon={icon} />
      </span>
      {word}
      {until === "" ? null : <span className="font-data text-hf-muted">{until}</span>}
    </span>
  );
}
