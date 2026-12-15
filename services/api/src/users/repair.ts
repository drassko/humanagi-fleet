/**
 * The repair step (F-31 Technical Plan §8): a timer in the API process, run by
 * one process at a time (`withExclusiveRun` with its own key). For each active
 * tenant it:
 * 1. voids the code of each expired invitation of an account this tenant
 *    created, once (`code_voided_at`). A failure is retried on the next pass.
 *    An account already used answers `used`, which is final.
 * 2. deletes invitations expired for more than 30 days.
 * 3. deletes accounts tagged for the tenant that are unused, in no other
 *    organization, more than an hour old, and that have no membership row.
 * 4. removes organization members without a membership row. The opposite
 *    leftover (a membership row whose person is not in the organization) is
 *    counted, not repaired.
 *
 * Every candidate is handled under its email lock, tried and never waited for.
 * A busy candidate is skipped until the next pass, so an invitation in
 * progress is never undone. The step never reads the audit log to decide
 * anything. Each pass logs its counts per tenant.
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "@humanagi/shared";
import { runOutsideEffect } from "../audit/outside-effect.js";
import type { Db, Query, TenantContext } from "../db/index.js";
import { expiredInvitations, membershipById } from "../db/tenant-people.js";
import type { BrokerClient } from "../provision/broker-client.js";
import { subjectHash } from "../provision/invitee.js";

export const REPAIR_LOCK_KEY = "humanagi.users.repair";
const DAY_MS = 86_400_000;
/** Invitations are deleted this long after they expire (§8 step 2). */
export const EXPIRED_KEEP_MS = 30 * DAY_MS;
/** A tagged account younger than this may belong to an invitation in progress (§8 step 3). */
export const ACCOUNT_GRACE_MS = 3_600_000;

export type RepairDb = Pick<Db, "tx" | "repairTenants" | "withEmailLock" | "withExclusiveRun">;

export interface RepairCounts {
  codesVoided: number;
  invitationsExpired: number;
  accountsDiscarded: number;
  orgMembersRemoved: number;
  /** Membership rows whose person is not in the organization: counted, not repaired. */
  missingFromOrganization: number;
  /** Used accounts left without a membership: counted, not deleted (they give no access). */
  usedLeftovers: number;
  skippedBusy: number;
  failed: number;
}

export interface RepairDeps {
  db: RepairDb;
  broker: BrokerClient;
  logger: Pick<Logger, "info" | "warn" | "error">;
  now?: () => Date;
}

/** A candidate changed between listing and its lock: left for the next pass. */
class Changed extends Error {
  override name = "Changed";
}

const emailKey = (tenantId: string, email: string | null) =>
  `humanagi.invite:${tenantId}:${(email ?? "").toLowerCase()}`;

const empty = (): RepairCounts => ({
  codesVoided: 0,
  invitationsExpired: 0,
  accountsDiscarded: 0,
  orgMembersRemoved: 0,
  missingFromOrganization: 0,
  usedLeftovers: 0,
  skippedBusy: 0,
  failed: 0,
});

export function createRepair(deps: RepairDeps) {
  const now = deps.now ?? (() => new Date());
  const { db, broker } = deps;

  async function tenant(tenantId: string, orgId: string): Promise<RepairCounts> {
    const counts = empty();
    const ctx = (): TenantContext => ({
      tenantId,
      requestId: `repair-${randomUUID()}`,
      actor: { kind: "system" },
    });
    const run =
      (c: TenantContext) =>
      <T>(fn: (q: Query) => Promise<T>): Promise<T> =>
        db.tx(c, fn);
    const subjects = () =>
      db.tx(
        ctx(),
        async (q) =>
          new Set(
            (
              await q.query<{ out_subject: string }>(
                "SELECT out_subject FROM app.tenant_member_subjects()",
              )
            ).map((r) => r.out_subject),
          ),
      );

    /** Runs `fn` under the candidate's email lock; counts a busy lock or a failure. */
    async function locked(email: string | null, fn: () => Promise<void>): Promise<void> {
      try {
        const out = await db.withEmailLock(emailKey(tenantId, email), fn);
        if (out === "busy") counts.skippedBusy += 1;
      } catch (err) {
        if (err instanceof Changed) return;
        counts.failed += 1;
        deps.logger.warn(
          { event: "users.repair.candidate_failed", tenant_id: tenantId, err },
          "repair candidate failed",
        );
      }
    }

    // 1. Expired codes.
    const expired = await db.tx(ctx(), (q) => expiredInvitations(q, now()));
    for (const inv of expired) {
      await locked(inv.email, async () => {
        const outcome = await runOutsideEffect(
          run(ctx()),
          {
            action: "users.invitation.code_voided",
            target: { kind: "membership", id: inv.membershipId },
            details: { invitation_id: inv.invitationId },
          },
          async (q) => {
            const m = await membershipById(q, inv.membershipId);
            const still =
              m?.status === "invited" &&
              m.invitationId === inv.invitationId &&
              m.invitedUntil !== null &&
              new Date(m.invitedUntil).getTime() === inv.invitedUntil.getTime();
            if (!still) throw new Changed("the invitation changed");
          },
          () =>
            broker.reissueCode({
              tenantId,
              orgId,
              subject: inv.subject,
              admin: false,
              discard: true,
            }),
          deps.logger,
          {
            refused: (r) => r.kind === "not-owned",
            complete: async (q) => {
              await q.query(
                "UPDATE app.memberships SET code_voided_at = $2 WHERE id = $1 AND invitation_id = $3",
                [inv.membershipId, now(), inv.invitationId],
              );
            },
          },
        );
        if (outcome.kind !== "not-owned") counts.codesVoided += 1;
      });
    }

    // 2. Invitations expired for more than 30 days.
    counts.invitationsExpired = await db.tx(ctx(), async (q) => {
      const rows = await q.query<{ id: string; invitation_id: string }>(
        `DELETE FROM app.memberships WHERE status = 'invited' AND invited_until < $1
         RETURNING id, invitation_id`,
        [new Date(now().getTime() - EXPIRED_KEEP_MS)],
      );
      for (const r of rows) {
        q.audit({
          action: "users.invitation.expired",
          target: { kind: "membership", id: r.id },
          details: { invitation_id: r.invitation_id },
        });
      }
      return rows.length;
    });

    // 3. Accounts left behind.
    const members = await subjects();
    const tagged = await broker.taggedAccounts({ tenantId, orgId });
    for (const acct of tagged) {
      if (members.has(acct.subject)) continue;
      if (acct.used) {
        counts.usedLeftovers += 1;
        continue;
      }
      const young =
        acct.createdAt === null || acct.createdAt.getTime() > now().getTime() - ACCOUNT_GRACE_MS;
      if (acct.inOtherOrganization || young) continue;
      await locked(acct.email, async () => {
        if ((await subjects()).has(acct.subject)) throw new Changed("now a member");
        const out = await runOutsideEffect(
          run(ctx()),
          {
            action: "users.invitation.discarded",
            target: { kind: "person" },
            details: { subject_hash: subjectHash(acct.subject) },
          },
          () => Promise.resolve(),
          () => broker.discardInvitee({ tenantId, orgId, subject: acct.subject }),
          deps.logger,
          { refused: (r) => r.kind !== "discarded" },
        );
        if (out.kind === "discarded") counts.accountsDiscarded += 1;
      });
    }

    // 4. Organization memberships left behind, and the opposite leftover counted.
    const orgMembers = await broker.orgMembers({ tenantId, orgId });
    const inOrg = new Set(orgMembers.map((m) => m.subject));
    const current = await subjects();
    counts.missingFromOrganization = [...current].filter((s) => !inOrg.has(s)).length;
    for (const m of orgMembers) {
      if (current.has(m.subject)) continue;
      await locked(m.email, async () => {
        if ((await subjects()).has(m.subject)) throw new Changed("now a member");
        await runOutsideEffect(
          run(ctx()),
          {
            action: "users.org_membership.removed",
            target: { kind: "person" },
            details: { subject_hash: subjectHash(m.subject) },
          },
          () => Promise.resolve(),
          () => broker.leaveOrganization({ tenantId, orgId, subject: m.subject }),
          deps.logger,
        );
        counts.orgMembersRemoved += 1;
      });
    }
    return counts;
  }

  /** One pass over every active tenant; null when another process is running one. */
  async function runOnce(): Promise<Map<string, RepairCounts> | null> {
    return db.withExclusiveRun(REPAIR_LOCK_KEY, async () => {
      const all = new Map<string, RepairCounts>();
      for (const { tenantId, orgId } of await db.repairTenants()) {
        try {
          const counts = await tenant(tenantId, orgId);
          all.set(tenantId, counts);
          deps.logger.info(
            { event: "users.repair.tenant", tenant_id: tenantId, ...counts },
            "repair pass",
          );
        } catch (err) {
          deps.logger.warn(
            { event: "users.repair.tenant_failed", tenant_id: tenantId, err },
            "repair pass failed for a tenant",
          );
        }
      }
      return all;
    });
  }

  return { runOnce };
}

export interface RepairTimer {
  stop(): Promise<void>;
  runOnce(): Promise<Map<string, RepairCounts> | null>;
}

/** The timer, like the session sweeper's: one pass every `intervalMs`, never two at once. */
export function startRepair(deps: RepairDeps & { intervalMs: number }): RepairTimer {
  const repair = createRepair(deps);
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running !== undefined) return;
    running = repair
      .runOnce()
      .catch((err: unknown) => {
        deps.logger.warn({ err }, "repair pass failed; next pass at the next interval");
      })
      .finally(() => {
        running = undefined;
      });
  }, deps.intervalMs);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
    runOnce: () => repair.runOnce(),
  };
}
