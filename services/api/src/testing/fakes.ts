// Synthetic test data: not real people or tenants (CLAUDE.md §5.2).
/**
 * In-memory fakes for the API's unit tests: a database holding sessions,
 * persons, tenants, memberships and grants, and an OIDC client that returns
 * preset claims. The integration tests in `test/` use the real ones.
 */
import { randomUUID } from "node:crypto";
import type { Grant } from "@humanagi/shared/access";
import type { AuthConfig } from "../config.js";
import type { AuditEntry, Query, SessionRow, Settings } from "../db/index.js";
import type { AuditTail } from "../db/audited-tx.js";
import type { ServerDb } from "../server.js";
import { IdpUnavailable, TokenInvalid, type IdClaims, type Oidc } from "../auth/oidc.js";
import { hashSessionId } from "../auth/session.js";
import type {
  AdminInvitedWire,
  BrokerClient,
  BrokerTenant,
  CreateTenantBody,
  InviteAdminBody,
  TenantCreated,
} from "../provision/broker-client.js";

export const TEST_ORIGIN = "https://console.example.test";

export const TEST_AUTH: AuthConfig = {
  publicOrigin: TEST_ORIGIN,
  oidcInternalUrl: "https://keycloak.example.test/auth",
  consoleClientSecret: "test-secret",
  cookieKey: Buffer.alloc(32, 7),
  rateLimitPerMin: 1000,
  sessionIdleS: 1800,
  sessionMaxS: 36000,
  mfaMaxAgeS: 36000,
};

export interface FakeTenant {
  id: string;
  name: string;
  status: string;
}

export class FakeDb implements ServerDb {
  sessions = new Map<string, SessionRow>();
  persons = new Map<
    string,
    { id: string; name: string; email: string | null; codeExpiresAt: Date | null }
  >();
  tenants = new Map<string, FakeTenant>();
  /** org ID → tenant ID */
  orgs = new Map<string, string>();
  memberships = new Map<string, string>(); // `${tenant}/${person}` → status
  grants = new Map<string, Grant[]>(); // `${tenant}/${person}` → grants
  platformGrants = new Set<string>();
  touches = 0;
  /** Emails of people holding a platform grant (F-31). */
  platformEmails = new Set<string>();
  /** Email-lock keys currently held; `withEmailLock` answers "busy" for these (F-31). */
  heldLocks = new Set<string>();
  /**
   * Consulted first for every query in `tx` (F-31 route tests): return rows to
   * answer, or undefined to fall through to the built-in answers.
   */
  onQuery?: (sql: string, params: unknown[]) => object[] | undefined;
  /** When set, queued audit entries are recorded here instead of refused. */
  audits?: AuditEntry[];

  ping = () => Promise.resolve();

  async tx<T>(
    ctx: { tenantId: string; personId?: string },
    fn: (q: Query) => Promise<T>,
  ): Promise<T> {
    const key = `${ctx.tenantId}/${ctx.personId ?? ""}`;
    const afterCommit: (() => void)[] = [];
    const afterAudit: ((tail: AuditTail) => Promise<void>)[] = [];
    const q: Query = {
      query: <R extends object>(sql: string, params: unknown[] = []): Promise<R[]> => {
        const answered = this.onQuery?.(sql, params);
        if (answered !== undefined) return Promise.resolve(answered as R[]);
        if (sql.includes("app.memberships")) {
          const status = this.memberships.get(key);
          return Promise.resolve((status === undefined ? [] : [{ status }]) as R[]);
        }
        if (sql.includes("FROM app.role_grants WHERE person_id")) {
          // Sign-in reads grants directly (F-31 §7), whatever the membership's status.
          const rows = this.grants.get(key) ?? [];
          return Promise.resolve(rows.map((g) => ({ role: g.role, site_id: g.siteId })) as R[]);
        }
        if (sql.includes("app.current_grants()")) {
          const active = this.memberships.get(key) === "active";
          const rows = active ? (this.grants.get(key) ?? []) : [];
          return Promise.resolve(rows.map((g) => ({ role: g.role, site_id: g.siteId })) as R[]);
        }
        return Promise.reject(new Error(`FakeDb: unexpected query ${sql}`));
      },
      audit: (entry) => {
        if (this.audits === undefined) throw new Error("FakeDb: audit not supported");
        this.audits.push(entry);
        const seq = BigInt(this.audits.length);
        return {
          get seq() {
            return seq;
          },
        };
      },
      afterCommit: (fn) => {
        afterCommit.push(fn);
      },
      afterAudit: (fn) => {
        afterAudit.push(fn);
      },
    };
    // As runAuditedTx: afterAudit callbacks run once fn resolves, before the
    // commit; afterCommit callbacks after it; neither if fn throws.
    const value = await fn(q);
    const tail: AuditTail = {
      query: (sql, params) => q.query(sql, params),
      seqOf: (ref) => ref.seq,
    };
    for (const callback of afterAudit) await callback(tail);
    for (const callback of afterCommit) callback();
    return value;
  }

  resolveTenant = (orgId: string) => {
    const tenantId = this.orgs.get(orgId);
    const t = tenantId === undefined ? undefined : this.tenants.get(tenantId);
    return Promise.resolve(t === undefined ? null : { tenantId: t.id, status: t.status });
  };

  upsertPerson = (subject: string, name: string, email: string | null) => {
    const person = this.persons.get(subject) ?? {
      id: randomUUID(),
      name,
      email,
      codeExpiresAt: null,
    };
    Object.assign(person, { name, email });
    this.persons.set(subject, person);
    return Promise.resolve({ personId: person.id, codeExpiresAt: person.codeExpiresAt });
  };

  personCodeUsed = (personId: string) => {
    for (const p of this.persons.values()) if (p.id === personId) p.codeExpiresAt = null;
    return Promise.resolve();
  };

  tenantSummary = (tenantId: string) => {
    const t = this.tenants.get(tenantId);
    return Promise.resolve(t === undefined ? null : { name: t.name, status: t.status });
  };

  platformGrantOf = (personId: string) => Promise.resolve(this.platformGrants.has(personId));

  platformGrantForEmail = (email: string) =>
    Promise.resolve(this.platformEmails.has(email.toLowerCase()));

  /** Tenants listed by `repairTenants` (F-31 repair step). */
  repairList: { tenantId: string; orgId: string }[] = [];
  repairTenants = () => Promise.resolve(this.repairList);

  withExclusiveRun = async <T>(key: string, fn: () => Promise<T>): Promise<T | null> => {
    if (this.heldLocks.has(key)) return null;
    this.heldLocks.add(key);
    try {
      return await fn();
    } finally {
      this.heldLocks.delete(key);
    }
  };

  withEmailLock = async <T>(key: string, fn: () => Promise<T>): Promise<T | "busy"> => {
    if (this.heldLocks.has(key)) return "busy";
    this.heldLocks.add(key);
    try {
      return await fn();
    } finally {
      this.heldLocks.delete(key);
    }
  };

  sessionCreate = (s: {
    idHash: Buffer;
    personId: string;
    authority: "platform" | "tenant";
    tenantId: string | null;
    orgAlias: string | null;
    kcSid: string;
    stepUpAt: Date | null;
    now: Date;
    expiresAt: Date;
  }) => {
    this.sessions.set(s.idHash.toString("hex"), {
      personId: s.personId,
      authority: s.authority,
      tenantId: s.tenantId,
      orgAlias: s.orgAlias,
      kcSid: s.kcSid,
      stepUpAt: s.stepUpAt,
      createdAt: s.now,
      lastActiveAt: s.now,
      expiresAt: s.expiresAt,
    });
    return Promise.resolve();
  };

  sessionGet = (idHash: Buffer) =>
    Promise.resolve(this.sessions.get(idHash.toString("hex")) ?? null);

  sessionTouch = (idHash: Buffer, now: Date) => {
    const s = this.sessions.get(idHash.toString("hex"));
    if (s !== undefined) s.lastActiveAt = now;
    this.touches += 1;
    return Promise.resolve();
  };

  sessionDelete = (idHash: Buffer) => {
    this.sessions.delete(idHash.toString("hex"));
    return Promise.resolve();
  };

  sessionPerson = (idHash: Buffer) => {
    const s = this.sessions.get(idHash.toString("hex"));
    const p =
      s === undefined ? undefined : [...this.persons.values()].find((x) => x.id === s.personId);
    return Promise.resolve(p === undefined ? null : { id: p.id, name: p.name, email: p.email });
  };

  /** person ID → settings */
  settings = new Map<string, Settings>();

  settingsGet = (idHash: Buffer): Promise<Settings | null> => {
    const s = this.sessions.get(idHash.toString("hex"));
    return Promise.resolve(s === undefined ? null : (this.settings.get(s.personId) ?? null));
  };

  settingsPut = (idHash: Buffer, settings: Settings) => {
    const s = this.sessions.get(idHash.toString("hex"));
    if (s === undefined) return Promise.reject(new Error("session not found"));
    this.settings.set(s.personId, { ...settings });
    return Promise.resolve();
  };

  /** A tenant with one organization; returns its IDs. */
  addTenant(name: string, status = "active"): { tenantId: string; orgId: string } {
    const tenantId = randomUUID();
    const orgId = randomUUID();
    this.tenants.set(tenantId, { id: tenantId, name, status });
    this.orgs.set(orgId, tenantId);
    return { tenantId, orgId };
  }

  member(tenantId: string, personId: string, status: string, grants: Grant[]): void {
    this.memberships.set(`${tenantId}/${personId}`, status);
    this.grants.set(`${tenantId}/${personId}`, grants);
  }
}

export function claims(overrides: Partial<IdClaims> = {}): IdClaims {
  return {
    sub: "subject-1",
    sid: "kc-sid-1",
    acr: "1",
    amr: ["pwd"],
    authTime: Math.floor(Date.now() / 1000),
    orgs: [],
    name: "Tara Admin",
    preferredUsername: "tara@example.test",
    email: "tara@example.test",
    ...overrides,
  };
}

/** An OIDC client whose exchange and verify answer from a queue of results. */
export class FakeOidc implements Oidc {
  readonly issuer = `${TEST_ORIGIN}/auth/realms/humanagi`;
  readonly redirectUri = `${TEST_ORIGIN}/v1/auth/callback`;
  /** What the next `verify` returns, in order; an Error is thrown. */
  next: (IdClaims | Error)[] = [];
  down = false;
  lastNonce: string | undefined;

  authorizationUrl(req: {
    state: string;
    promptLogin: boolean;
    mfa: boolean;
    loginHint?: string;
    scope: string;
  }) {
    const p = new URLSearchParams({ state: req.state, scope: req.scope });
    if (req.promptLogin) p.set("prompt", "login");
    if (req.mfa) p.set("acr_values", "mfa");
    if (req.loginHint !== undefined) p.set("login_hint", req.loginHint);
    return `${this.issuer}/protocol/openid-connect/auth?${p.toString()}`;
  }

  exchange(code: string) {
    if (this.down || code === "refused") return Promise.reject(new IdpUnavailable("down"));
    return Promise.resolve({ idToken: `token-for-${code}` });
  }

  verify(_idToken: string, expect: { nonce?: string }) {
    this.lastNonce = expect.nonce;
    const result = this.next.shift();
    if (result === undefined) return Promise.reject(new TokenInvalid("no claims queued"));
    return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  }

  ready() {
    return this.down ? Promise.reject(new IdpUnavailable("down")) : Promise.resolve();
  }

  logoutUrl() {
    return `${this.issuer}/protocol/openid-connect/logout?client_id=humanagi-console`;
  }
}

/**
 * A signed-in tenant member in `db` (F-31 route tests): the tenant, an active
 * membership with `grants`, and a session. Returns the headers a console
 * request carries. `stepUpAt` is the second factor's time (admin routes).
 */
export function fakeTenantSession(
  db: FakeDb,
  options: {
    tenantId: string;
    grants: Grant[];
    stepUpAt?: Date | null;
    now?: Date;
    personId?: string;
  },
): { personId: string; headers: Record<string, string> } {
  const now = options.now ?? new Date();
  const personId = options.personId ?? randomUUID();
  const cookie = randomUUID();
  db.member(options.tenantId, personId, "active", options.grants);
  db.persons.set(`subject-${personId}`, {
    id: personId,
    name: "Test Person",
    email: `${personId}@example.test`,
    codeExpiresAt: null,
  });
  db.sessions.set(hashSessionId(cookie).toString("hex"), {
    personId,
    authority: "tenant",
    tenantId: options.tenantId,
    orgAlias: "test-org",
    kcSid: randomUUID(),
    stepUpAt: options.stepUpAt ?? null,
    createdAt: now,
    lastActiveAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
  });
  return {
    personId,
    headers: {
      cookie: `__Host-hf_session=${cookie}`,
      "x-hf-context": `tenant:${options.tenantId}`,
      "sec-fetch-site": "same-origin",
    },
  };
}

/**
 * A signed-in super admin in `db` (F-39 route tests): the platform grant and a
 * platform session. `stepUpAt` is the second factor's time.
 */
export function fakePlatformSession(
  db: FakeDb,
  options: { stepUpAt?: Date | null; now?: Date; personId?: string } = {},
): { personId: string; headers: Record<string, string> } {
  const now = options.now ?? new Date();
  const personId = options.personId ?? randomUUID();
  const cookie = randomUUID();
  db.platformGrants.add(personId);
  db.sessions.set(hashSessionId(cookie).toString("hex"), {
    personId,
    authority: "platform",
    tenantId: null,
    orgAlias: null,
    kcSid: randomUUID(),
    stepUpAt: options.stepUpAt ?? null,
    createdAt: now,
    lastActiveAt: now,
    expiresAt: new Date(now.getTime() + 3_600_000),
  });
  return {
    personId,
    headers: {
      cookie: `__Host-hf_session=${cookie}`,
      "x-hf-context": "platform",
      "sec-fetch-site": "same-origin",
    },
  };
}

/**
 * A broker client with scripted answers (F-31 route tests): records every
 * call; `answers` per verb, defaulting to a new account with a fixed code.
 */
export class FakeBroker implements BrokerClient {
  calls: { verb: string; args: unknown }[] = [];
  answers: Partial<{ [K in keyof BrokerClient]: (args: unknown) => unknown }> = {};

  #call<T>(verb: keyof BrokerClient, args: unknown, fallback: () => T): Promise<T> {
    this.calls.push({ verb, args });
    const scripted = this.answers[verb];
    if (scripted === undefined) return Promise.resolve(fallback());
    // A scripted answer may throw; the Promise executor turns that into a rejection.
    return new Promise<T>((resolve) => resolve(scripted(args) as T));
  }

  ensureInvitee(a: Parameters<BrokerClient["ensureInvitee"]>[0]) {
    return this.#call("ensureInvitee", a, () => ({
      kind: "new" as const,
      subject: `subject-${a.email}`,
      code: "FAKECODEABCDEFGHJKLM",
      name: `${a.firstName} ${a.lastName}`,
      email: a.email.toLowerCase(),
    }));
  }
  reissueCode(a: Parameters<BrokerClient["reissueCode"]>[0]) {
    return this.#call("reissueCode", a, () => ({
      kind: "code" as const,
      code: a.discard ? null : "FAKECODE2ABCDEFGHJKL",
    }));
  }
  leaveOrganization(a: Parameters<BrokerClient["leaveOrganization"]>[0]) {
    return this.#call("leaveOrganization", a, () => undefined);
  }
  discardInvitee(a: Parameters<BrokerClient["discardInvitee"]>[0]) {
    return this.#call("discardInvitee", a, () => ({ kind: "discarded" as const }));
  }
  taggedAccounts(a: Parameters<BrokerClient["taggedAccounts"]>[0]) {
    return this.#call("taggedAccounts", a, () => []);
  }
  orgMembers(a: Parameters<BrokerClient["orgMembers"]>[0]) {
    return this.#call("orgMembers", a, () => []);
  }
  // F-39's platform verbs. A scripted answer may throw ProvisionRefusedError,
  // BrokerUnavailable or BrokerTimeout, or return a promise that resolves later.
  listTenants(requestId: string) {
    return this.#call("listTenants", { requestId }, (): BrokerTenant[] => []);
  }
  createTenant(requestId: string, body: CreateTenantBody) {
    return this.#call("createTenant", { requestId, ...body }, (): TenantCreated => ({
      tenantId: "00000000-0000-4000-8000-0000000000a1",
      personId: "00000000-0000-4000-8000-0000000000b1",
      link: `https://console.example.test/v1/auth/login?intent=tenant&org=${body.alias}`,
      code: "FAKECODEABCDEFGHJKLM",
      invitedUntil: "2026-12-23T10:00:00.000Z",
    }));
  }
  inviteTenantAdmin(requestId: string, body: InviteAdminBody) {
    return this.#call("inviteTenantAdmin", { requestId, ...body }, (): AdminInvitedWire => ({
      membershipId: "00000000-0000-4000-8000-0000000000c1",
      personId: "00000000-0000-4000-8000-0000000000b1",
      link: "https://console.example.test/v1/auth/login?intent=tenant",
      code: "FAKECODE2ABCDEFGHJKL",
      invitedUntil: "2026-12-23T10:00:00.000Z",
    }));
  }
}
