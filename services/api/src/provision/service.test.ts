// Synthetic test data: not real people or organizations (CLAUDE.md §5.2).
/**
 * The provisioning service's refusals against fakes (F-39, plan item 18):
 * each validation path, and the checks that refuse before any Keycloak write.
 * The real Keycloak and database are in test/provision/provision.int.test.ts.
 */
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { createLogger } from "@humanagi/shared";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuditRef, Query } from "../db/index.js";
import type { PlatformContext, PlatformDb } from "../db/platform.js";
import { FakeKeycloak } from "../testing/fake-keycloak.js";
import { ProvisionRefused, type RefusalCode } from "./refused.js";
import { createProvisioning, type Person } from "./service.js";

/** What the fake database answers to the provisioning functions. */
interface DbAnswers {
  tenantByOrg: Record<string, unknown>[];
  tenantById: Record<string, unknown>[];
  inviteCheck: string;
  lock: "free" | "busy";
}

function fakePlatformDb(answers: DbAnswers): PlatformDb {
  const query: Query = {
    query<R extends object>(sql: string): Promise<R[]> {
      if (sql.includes("prov_tenant_by_org")) return Promise.resolve(answers.tenantByOrg as R[]);
      if (sql.includes("prov_tenant(")) return Promise.resolve(answers.tenantById as R[]);
      if (sql.includes("prov_invite_check")) {
        return Promise.resolve([{ result: answers.inviteCheck }] as R[]);
      }
      return Promise.reject(new Error(`fake platform db: unexpected ${sql}`));
    },
    audit(): AuditRef {
      return { seq: 1n };
    },
    afterCommit: () => undefined,
    afterAudit: () => undefined,
  };
  return {
    platformTx: (_ctx, fn) => fn(query),
    withLock: (_key, fn) => (answers.lock === "busy" ? Promise.resolve("busy") : fn()),
    close: () => Promise.resolve(),
  };
}

const quiet = createLogger(
  "api-test",
  new Writable({
    write(_c, _e, cb) {
      cb();
    },
  }),
);

let kc: FakeKeycloak;
let answers: DbAnswers;
const ctx: PlatformContext = {
  requestId: "test:service",
  actor: { kind: "person", id: randomUUID() },
};
const admin: Person = { email: "ana@acme.example", firstName: "Ana", lastName: "Admin" };

const service = () =>
  createProvisioning({
    platformDb: fakePlatformDb(answers),
    keycloak: kc.admin(),
    publicOrigin: "https://console.example.test",
    logger: quiet,
  });

const tenantRow = (status: string, orgId = "org-1") => ({
  out_id: randomUUID(),
  out_name: "Acme Plant",
  out_org_id: orgId,
  out_status: status,
  out_email_domains: ["acme.example"],
  out_created_at: new Date(),
});

async function refusedWith(action: Promise<unknown>): Promise<RefusalCode> {
  const err = await action.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProvisionRefused);
  return (err as ProvisionRefused).code;
}

/** No Keycloak call but reads. */
const keycloakWrites = () => kc.calls.filter((c) => !c.startsWith("GET "));

beforeEach(() => {
  kc = new FakeKeycloak();
  answers = { tenantByOrg: [], tenantById: [], inviteCheck: "ok", lock: "free" };
});

describe("createTenant", () => {
  const create = (over: Partial<Parameters<ReturnType<typeof service>["createTenant"]>[1]> = {}) =>
    service().createTenant(ctx, {
      name: "Acme Plant",
      alias: "acme",
      emailDomains: ["acme.example"],
      admin,
      ...over,
    });

  it.each([
    ["an empty name", { name: "  " }, "name-invalid"],
    ["a name over 200 characters", { name: "x".repeat(201) }, "name-invalid"],
    ["an alias with capitals", { alias: "Acme" }, "alias-invalid"],
    [
      "an admin email that is not an address",
      { admin: { ...admin, email: "ana" } },
      "email-invalid",
    ],
    ["an admin without a last name", { admin: { ...admin, lastName: " " } }, "name-invalid"],
    ["no email domains", { emailDomains: [] }, "domains-required"],
  ] as const)("refuses %s", async (_label, over, code) => {
    expect(await refusedWith(create(over))).toBe(code);
    expect(kc.calls).toEqual([]);
  });

  it("refuses in-progress while another create holds the alias lock", async () => {
    answers.lock = "busy";
    expect(await refusedWith(create())).toBe("in-progress");
    expect(kc.calls).toEqual([]);
  });

  it("refuses tenant-exists for an active tenant, before any Keycloak write (D5)", async () => {
    const orgId = kc.addOrg("Acme Plant", "acme");
    answers.tenantByOrg = [tenantRow("active", orgId)];
    expect(await refusedWith(create())).toBe("tenant-exists");
    expect(keycloakWrites()).toEqual([]);
  });

  it("refuses alias-taken for an organization of another name, before any Keycloak write", async () => {
    kc.addOrg("Another Plant", "acme");
    expect(await refusedWith(create())).toBe("alias-taken");
    expect(keycloakWrites()).toEqual([]);
  });
});

describe("inviteTenantAdmin", () => {
  const invite = (a: Person = admin) =>
    service().inviteTenantAdmin(ctx, { tenantId: randomUUID(), admin: a, reason: null });

  it.each(["tenant-not-found", "tenant-not-active", "tenant-has-admins"] as const)(
    "refuses %s with no Keycloak call",
    async (check) => {
      answers.inviteCheck = check;
      expect(await refusedWith(invite())).toBe(check);
      expect(kc.calls).toEqual([]);
    },
  );

  it("refuses an invalid email and in-progress", async () => {
    expect(await refusedWith(invite({ ...admin, email: "ana" }))).toBe("email-invalid");
    answers.lock = "busy";
    expect(await refusedWith(invite())).toBe("in-progress");
    expect(kc.calls).toEqual([]);
  });
});

describe("setEmailDomains", () => {
  it("refuses an empty list and an unknown alias", async () => {
    expect(await refusedWith(service().setEmailDomains(ctx, "acme", []))).toBe("domains-required");
    expect(await refusedWith(service().setEmailDomains(ctx, "nobody", ["acme.example"]))).toBe(
      "tenant-not-found",
    );
  });
});
