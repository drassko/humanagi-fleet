// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * The invitee module over an in-memory Admin API (F-31, plan item 13): the
 * ownership rule, "used", codes only for unused owned accounts, and each verb's
 * refusals. The real Keycloak is in test/provision/broker.int.test.ts.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { CODE_SET_AT, PROVISIONED_FOR } from "../keycloak/realm/spec.js";
import { FakeKeycloak } from "../testing/fake-keycloak.js";
import { createInvitees, invitationTag, InviteeRefused, type Invitees } from "./invitee.js";

let kc: FakeKeycloak;
let v: Invitees;
let orgA: string;
let orgB: string;
const tenantA = randomUUID();
const tenantB = randomUUID();
let codes = 0;

beforeEach(() => {
  kc = new FakeKeycloak();
  v = createInvitees(kc.admin(), { code: () => `code-${(codes += 1)}-ABCDEFGHJKLMN` });
  orgA = kc.addOrg();
  orgB = kc.addOrg();
});

const ensure = (email: string, over: Partial<Parameters<Invitees["ensureInvitee"]>[0]> = {}) =>
  v.ensureInvitee({
    tenantId: tenantA,
    orgId: orgA,
    email,
    firstName: "Ana",
    lastName: "Invitee",
    admin: false,
    allowNew: true,
    allowExisting: false,
    ...over,
  });

describe("ensureInvitee", () => {
  it("creates a tagged account with a code, records the code, and joins the organization", async () => {
    const r = await ensure("Ana@Example.test");
    expect(r).toMatchObject({ kind: "new", email: "ana@example.test", name: "Ana Invitee" });
    if (r.kind !== "new") throw new Error("expected new");
    const u = kc.users.get(r.subject);
    expect(u?.attributes[PROVISIONED_FOR]).toEqual([invitationTag(tenantA)]);
    expect(u?.attributes[CODE_SET_AT]).toEqual([String(u?.passwordCreatedAt)]);
    expect(u?.requiredActions).toEqual(["UPDATE_PASSWORD"]);
    expect(kc.orgsOf(r.subject)).toEqual([orgA]);
  });

  it("adds CONFIGURE_TOTP for an admin invitee", async () => {
    const r = await ensure("admin@example.test", { admin: true });
    if (r.kind !== "new") throw new Error("expected new");
    expect(kc.users.get(r.subject)?.requiredActions).toEqual(["UPDATE_PASSWORD", "CONFIGURE_TOTP"]);
  });

  it("answers not-found without allowNew and changes nothing", async () => {
    expect(await ensure("nobody@example.test", { allowNew: false })).toEqual({ kind: "not-found" });
    expect(kc.users.size).toBe(0);
  });

  it("gives an unused owned account a fresh code (a retry), invalidating the old one", async () => {
    const first = await ensure("ana@example.test");
    const again = await ensure("ana@example.test");
    if (first.kind !== "new" || again.kind !== "new") throw new Error("expected new twice");
    expect(again.subject).toBe(first.subject);
    expect(again.code).not.toBe(first.code);
  });

  it("never gives a code to an account a person has used", async () => {
    const first = await ensure("ana@example.test");
    if (first.kind !== "new") throw new Error("expected new");
    kc.personSetsPassword(first.subject);
    expect(await ensure("ana@example.test", { allowExisting: true })).toMatchObject({
      kind: "existing",
      subject: first.subject,
    });
    // Without allowExisting (a site route) nothing changes either.
    expect(await ensure("ana@example.test")).toMatchObject({ kind: "existing" });
  });

  it("treats an operator reset as used (the attribute is gone or the time changed)", async () => {
    const first = await ensure("ana@example.test");
    if (first.kind !== "new") throw new Error("expected new");
    const u = kc.users.get(first.subject);
    if (u === undefined) throw new Error("no user");
    // person:reset-credentials sets a new temporary password and removes the attribute.
    u.passwordCreatedAt = (u.passwordCreatedAt ?? 0) + 100;
    expect(await ensure("ana@example.test", { allowExisting: true })).toMatchObject({
      kind: "existing",
    });
  });

  it("answers pending-elsewhere for an unused account of another tenant, and changes nothing", async () => {
    const theirs = await v.ensureInvitee({
      tenantId: tenantB,
      orgId: orgB,
      email: "ana@example.test",
      firstName: "Ana",
      lastName: "Invitee",
      admin: false,
      allowNew: true,
      allowExisting: false,
    });
    if (theirs.kind !== "new") throw new Error("expected new");
    const before = kc.users.get(theirs.subject)?.passwordCreatedAt;
    expect(await ensure("ana@example.test", { allowExisting: true })).toEqual({
      kind: "pending-elsewhere",
    });
    expect(kc.users.get(theirs.subject)?.passwordCreatedAt).toBe(before);
    expect(kc.orgsOf(theirs.subject)).toEqual([orgB]);
  });

  it("re-adds an owned account to the organization after a removal", async () => {
    const first = await ensure("ana@example.test");
    if (first.kind !== "new") throw new Error("expected new");
    kc.personSetsPassword(first.subject);
    await v.leaveOrganization({ orgId: orgA, subject: first.subject });
    expect(kc.orgsOf(first.subject)).toEqual([]);
    await ensure("ana@example.test", { allowExisting: true });
    expect(kc.orgsOf(first.subject)).toEqual([orgA]);
  });

  it("adds an existing, used account of another organization only with allowExisting", async () => {
    const u = kc.addUser("integrator@partner.test");
    kc.orgs.get(orgB)?.add(u.id);
    expect(await ensure("integrator@partner.test")).toMatchObject({ kind: "existing" });
    expect(kc.orgsOf(u.id)).toEqual([orgB]);
    await ensure("integrator@partner.test", { allowExisting: true });
    expect(kc.orgsOf(u.id).sort()).toEqual([orgA, orgB].sort());
  });

  it("refuses an email Keycloak rejects", async () => {
    await expect(ensure("not-an-email")).rejects.toBeInstanceOf(InviteeRefused);
  });

  it("accepts F-04's bare tenant-ID tag as owned", async () => {
    const r = await ensure("first@example.test");
    if (r.kind !== "new") throw new Error("expected new");
    const u = kc.users.get(r.subject);
    if (u === undefined) throw new Error("no user");
    u.attributes[PROVISIONED_FOR] = [tenantA];
    expect(await ensure("first@example.test")).toMatchObject({ kind: "new", subject: r.subject });
  });
});

// F-39 item 25a: the code step failed after the account was created.
describe("an account whose code step failed", () => {
  /** An account as ensureInvitee leaves it when setting the code fails: no password. */
  const passwordless = (email: string, options: Parameters<FakeKeycloak["addUser"]>[1] = {}) =>
    kc.addUser(email, { passwordCreatedAt: null, ...options });

  it("is unused when this platform tagged it: a retry gives it a code", async () => {
    const u = passwordless("halfway@example.test", {
      attributes: { [PROVISIONED_FOR]: [invitationTag(tenantA)] },
    });
    const r = await ensure("halfway@example.test", { allowExisting: true });
    expect(r).toMatchObject({ kind: "new", subject: u.id });
    expect(kc.users.get(u.id)?.attributes[CODE_SET_AT]).toBeDefined();
  });

  it("is used without a tag (single sign-on): it joins without a code", async () => {
    const u = passwordless("sso@example.test");
    expect(await ensure("sso@example.test", { allowExisting: true })).toMatchObject({
      kind: "existing",
      subject: u.id,
    });
  });

  it("is used when linked to an identity provider, even with a tag", async () => {
    const u = passwordless("linked@example.test", {
      attributes: { [PROVISIONED_FOR]: [invitationTag(tenantA)] },
      federatedIdentities: [{ identityProvider: "entra" }],
    });
    expect(await ensure("linked@example.test", { allowExisting: true })).toMatchObject({
      kind: "existing",
      subject: u.id,
    });
  });

  it("is still another tenant's: pending-elsewhere", async () => {
    passwordless("theirs@example.test", {
      attributes: { [PROVISIONED_FOR]: [invitationTag(tenantB)] },
    });
    expect(await ensure("theirs@example.test", { allowExisting: true })).toEqual({
      kind: "pending-elsewhere",
    });
  });
});

describe("reissueCode and discardInvitee", () => {
  it("sets a code only on an unused owned account; discard returns none", async () => {
    const r = await ensure("ana@example.test");
    if (r.kind !== "new") throw new Error("expected new");
    const args = { tenantId: tenantA, orgId: orgA, subject: r.subject, admin: false };
    const again = await v.reissueCode({ ...args, discard: false });
    expect(again).toMatchObject({ kind: "code" });
    expect(await v.reissueCode({ ...args, discard: true })).toEqual({ kind: "code", code: null });
    expect(
      await v.reissueCode({ ...args, tenantId: tenantB, orgId: orgB, discard: false }),
    ).toEqual({
      kind: "not-owned",
    });
    kc.personSetsPassword(r.subject);
    expect(await v.reissueCode({ ...args, discard: false })).toEqual({ kind: "used" });
  });

  it("deletes only unused owned accounts", async () => {
    const r = await ensure("ana@example.test");
    if (r.kind !== "new") throw new Error("expected new");
    const args = { tenantId: tenantA, orgId: orgA, subject: r.subject };
    expect(await v.discardInvitee({ ...args, tenantId: tenantB })).toEqual({ kind: "not-owned" });
    kc.orgs.get(orgB)?.add(r.subject);
    expect(await v.discardInvitee(args)).toEqual({ kind: "not-owned" });
    kc.orgs.get(orgB)?.delete(r.subject);
    expect(await v.discardInvitee(args)).toEqual({ kind: "discarded" });
    expect(kc.users.has(r.subject)).toBe(false);
  });
});

describe("the repair step's listings", () => {
  it("lists the tenant's tagged accounts with used and other-organization flags", async () => {
    const unused = await ensure("a@example.test");
    const used = await ensure("b@example.test");
    if (unused.kind !== "new" || used.kind !== "new") throw new Error("expected new");
    kc.personSetsPassword(used.subject);
    kc.orgs.get(orgB)?.add(used.subject);
    const list = await v.taggedAccounts({ tenantId: tenantA, orgId: orgA });
    expect(
      list
        .map((t) => [t.email, t.used, t.inOtherOrganization])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    ).toEqual([
      ["a@example.test", false, false],
      ["b@example.test", true, true],
    ]);
    expect(await v.orgMembers({ orgId: orgA })).toHaveLength(2);
  });
});
