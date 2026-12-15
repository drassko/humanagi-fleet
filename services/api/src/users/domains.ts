/**
 * Email domains per tenant (F-31 decision 19): the matching rule. A domain is
 * lower-cased, converted to its ASCII (IDNA) form, with a trailing dot
 * removed; an email matches a listed domain exactly. Subdomains do not match.
 */
import { domainToASCII } from "node:url";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** The normal form of a domain, or null when it is not a valid domain name. */
export function normalizeDomain(input: string): string | null {
  const trimmed = input.trim().toLowerCase().replace(/\.$/, "");
  if (trimmed === "" || trimmed.length > 253) return null;
  const ascii = domainToASCII(trimmed);
  if (ascii === "") return null;
  const labels = ascii.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  return ascii;
}

/** The normal form of an email's domain, or null. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return normalizeDomain(email.slice(at + 1));
}

/** True when the email's domain is exactly one of `domains` (already normal). */
export function domainAllowed(email: string, domains: readonly string[]): boolean {
  const domain = emailDomain(email);
  return domain !== null && domains.includes(domain);
}

/** Parses a comma-separated list; returns the normal forms, or the first invalid entry. */
export function parseDomainList(list: string): { domains: string[] } | { invalid: string } {
  const out: string[] = [];
  for (const entry of list.split(",")) {
    if (entry.trim() === "") continue;
    const d = normalizeDomain(entry);
    if (d === null) return { invalid: entry.trim() };
    if (!out.includes(d)) out.push(d);
  }
  return { domains: out };
}
