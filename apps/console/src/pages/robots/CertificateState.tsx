import { Icon } from "@humanagi/design-system";
import {
  BadgeCheck,
  Ban,
  CircleDashed,
  ClockAlert,
  KeyRound,
  Archive,
  CalendarClock,
  Hourglass,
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

/** Warnings before a certificate ends, in days (F-07, Technical Plan §10). */
export const WARN_DAYS = 30;
export const URGENT_DAYS = 7;

/** A UTC time to the minute, 24-hour: a token lives for 24 hours, so a date alone says too little. */
const minute = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function expiryWords(left: number): { icon: LucideIcon; word: string } {
  if (left <= 0) return { icon: Hourglass, word: "Expires today, enroll again" };
  if (left <= URGENT_DAYS)
    return { icon: Hourglass, word: `Expires in ${left} days, enroll again` };
  return { icon: CalendarClock, word: `Expires in ${left} days` };
}

/**
 * A robot's certificate state (F-07, Technical Plan §10): a neutral label with
 * an icon and words, never the robot status chip or a reserved status or
 * severity colour (rules 21 and 22). A valid certificate within 30 days of its
 * end says so, and within 7 days asks for a new enrollment; an open token says
 * until when it can be used.
 */
export function CertificateState({
  state,
  notAfter,
  tokenExpiresAt = null,
  now = new Date(),
}: {
  state: State;
  notAfter: string | null;
  tokenExpiresAt?: string | null;
  now?: Date;
}) {
  const left = state === "valid" ? daysLeft(notAfter, now) : null;
  const { icon, word } = left !== null && left <= WARN_DAYS ? expiryWords(left) : WORDS[state];
  const until =
    state === "valid" && notAfter !== null
      ? ` · until ${notAfter.slice(0, 10)}`
      : state === "token_issued" && tokenExpiresAt !== null
        ? ` · until ${minute(tokenExpiresAt)}`
        : "";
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
