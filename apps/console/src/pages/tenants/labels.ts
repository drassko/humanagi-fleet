/**
 * Words, icons and refusal sentences of the Tenants page (F-39 Technical Plan
 * §7, plan item 36).
 */
import { Ban, Check, Loader, type LucideIcon } from "lucide-react";
import { ApiError } from "../people-api";
import type { TenantSummary } from "./tenants-api";

/**
 * A tenant's status: a neutral chip with icon and word, never a robot status
 * colour (rule 22). Suspended uses `ban`, not `pause`: `pause` is the Paused
 * robot status's reserved icon (CLAUDE.md §20.5).
 */
export const TENANT_STATUS: Record<TenantSummary["status"], { icon: LucideIcon; word: string }> = {
  provisioning: { icon: Loader, word: "Setting up" },
  active: { icon: Check, word: "Active" },
  suspended: { icon: Ban, word: "Suspended" },
};

/** The reason the re-invite dialog fills in after a create timed out (§6). */
export const RECOVER_REASON = "Recover the first admin's code after a timeout";

export const ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** "a.example, b.example" → ["a.example", "b.example"]; commas or spaces separate. */
export function parseDomains(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((d) => d.trim())
    .filter((d) => d !== "");
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-12-16 10:42", 24-hour, in the browser's time zone (a platform page has no site). */
export function formatTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The form field a refusal belongs to; other refusals show as a banner. */
export function refusalField(err: unknown): "alias" | "domains" | "email" | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.type) {
    case "alias-taken":
      return "alias";
    case "domain-taken":
      return "domains";
    case "email-domain-not-allowed":
      return "email";
    default:
      return null;
  }
}

/** One sentence per refusal or failure of the tenant routes. */
export function tenantRefusalText(err: unknown): string {
  const type = err instanceof ApiError ? err.type : "internal";
  switch (type) {
    case "alias-taken":
      return "Another tenant already uses this alias.";
    case "name-taken":
      return "A tenant with this name already exists with another alias.";
    case "tenant-exists":
      return "This tenant is already set up. Refresh the list.";
    case "domains-differ":
      return "This tenant is being set up with other email domains. Finish its setup with the same domains.";
    case "domain-taken":
      return "One of these email domains already belongs to another tenant.";
    case "email-domain-not-allowed":
      return "The admin's email must use one of the tenant's email domains, unless the person already has an account.";
    case "pending-elsewhere":
      return "This person has a pending invitation from another tenant.";
    case "tenant-has-admins":
      return "This tenant already has an active tenant admin, who invites others.";
    case "tenant-not-active":
      return "This tenant is not active. Finish its setup first.";
    case "not-found":
      return "This tenant no longer exists. Refresh the list.";
    case "provisioning-in-progress":
    case "invitation-in-progress":
      return "The same change is already running. Wait a moment, then refresh the list.";
    case "forbidden":
      return "This person cannot be invited.";
    case "rate-limited":
      return "You have made many changes in the last hour. Try again later.";
    case "validation":
      return err instanceof ApiError && err.detail !== undefined
        ? err.detail
        : "Some values are not valid.";
    case "provisioning-unavailable":
      return "Tenant setup could not be reached. Try again.";
    case "provisioning-timeout":
      return "The setup may still be running. Refresh the list before trying again.";
    default:
      return "Something went wrong. Try again; if it keeps failing, send the request ID to support.";
  }
}

/** 503: the request may be sent again as it is. */
export const isUnavailable = (err: unknown) => err instanceof ApiError && err.status === 503;
/** 504: the setup may have finished; refresh before anything else. */
export const isTimeout = (err: unknown) => err instanceof ApiError && err.status === 504;
