/**
 * The people queries of F-31 (Technical Plan §2, §4, §5, §8), each written once
 * and run inside a tenant transaction (`db.tx` / `request.tenantTx`), so
 * row-level security limits every one of them to the current tenant. Names and
 * emails come through `app.tenant_people()`, the only way a tenant transaction
 * reads `app.persons` (ADR-0037 T2).
 */
import type { TenantRole } from "@humanagi/shared/access";
import type { Query } from "./audited-tx.js";

export type MembershipStatus = "active" | "invited" | "suspended";

export interface GrantRow {
  grantId: string;
  role: TenantRole;
  siteId: string | null;
}

export interface PersonRow {
  membershipId: string;
  personId: string;
  name: string;
  email: string | null;
  status: MembershipStatus;
  invitedUntil: Date | null;
  /** The inviter; `name` is null when the inviter is no longer a member. */
  invitedBy: { personId: string; name: string | null } | null;
  joinedWithCode: boolean;
  grants: GrantRow[];
}

export interface MemberRow {
  membershipId: string;
  personId: string;
  subject: string;
  name: string;
  email: string | null;
  status: MembershipStatus;
  invitationId: string | null;
  invitedUntil: Date | null;
  accountCreated: boolean;
  grants: GrantRow[];
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Opaque cursor: base64url of the last row's sort key (name) and person ID. */
export function encodeCursor(name: string, personId: string): string {
  return Buffer.from(JSON.stringify([name, personId])).toString("base64url");
}

export function decodeCursor(cursor: string): { name: string; personId: string } | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === "string" &&
      typeof value[1] === "string" &&
      /^[0-9a-f-]{36}$/i.test(value[1])
    ) {
      return { name: value[0], personId: value[1] };
    }
  } catch {
    // Falls through: an unreadable cursor is answered as invalid by the caller.
  }
  return null;
}

interface PersonDbRow {
  membership_id: string;
  person_id: string;
  name: string;
  email: string | null;
  status: MembershipStatus;
  invited_until: Date | null;
  invited_by: string | null;
  invited_by_name: string | null;
  account_created: boolean;
  grants: GrantRow[];
}

const GRANTS_JSON = `coalesce(
    json_agg(json_build_object('grantId', g.id, 'role', g.role, 'siteId', g.site_id)
             ORDER BY g.created_at, g.id) FILTER (WHERE g.id IS NOT NULL),
    '[]'::json)`;

/**
 * The tenant's people, ordered by name. With `siteId`, only people with a grant
 * on that site or an all-sites grant (the site route; its caller filters the
 * grants with `visibleGrants`).
 */
export async function listPeople(
  q: Query,
  options: { siteId?: string; after?: { name: string; personId: string }; limit: number },
): Promise<Page<PersonRow>> {
  const rows = await q.query<PersonDbRow>(
    `WITH people AS (SELECT * FROM app.tenant_people())
     SELECT m.id AS membership_id, m.person_id, p.out_name AS name, p.out_email AS email, m.status, m.invited_until,
            m.invited_by, ib.out_name AS invited_by_name, m.account_created,
            ${GRANTS_JSON} AS grants
     FROM app.memberships m
     JOIN people p ON p.out_person_id = m.person_id
     LEFT JOIN people ib ON ib.out_person_id = m.invited_by
     LEFT JOIN app.role_grants g ON g.person_id = m.person_id
     WHERE ($1::uuid IS NULL OR EXISTS (
             SELECT 1 FROM app.role_grants x
             WHERE x.person_id = m.person_id AND (x.site_id = $1::uuid OR x.site_id IS NULL)))
       AND ($2::text IS NULL OR (p.out_name, m.person_id) > ($2::text, $3::uuid))
     GROUP BY m.id, m.person_id, p.out_name, p.out_email, m.status, m.invited_until, m.invited_by,
              ib.out_name, m.account_created
     ORDER BY p.out_name, m.person_id
     LIMIT $4`,
    [
      options.siteId ?? null,
      options.after?.name ?? null,
      options.after?.personId ?? null,
      options.limit + 1,
    ],
  );
  const more = rows.length > options.limit;
  const items = rows.slice(0, options.limit).map(toPerson);
  const last = items.at(-1);
  return {
    items,
    nextCursor: more && last !== undefined ? encodeCursor(last.name, last.personId) : null,
  };
}

/** One person of the tenant, in the list's shape. */
export async function personById(q: Query, personId: string): Promise<PersonRow | null> {
  const rows = await q.query<PersonDbRow>(
    `WITH people AS (SELECT * FROM app.tenant_people())
     SELECT m.id AS membership_id, m.person_id, p.out_name AS name, p.out_email AS email, m.status, m.invited_until,
            m.invited_by, ib.out_name AS invited_by_name, m.account_created,
            ${GRANTS_JSON} AS grants
     FROM app.memberships m
     JOIN people p ON p.out_person_id = m.person_id
     LEFT JOIN people ib ON ib.out_person_id = m.invited_by
     LEFT JOIN app.role_grants g ON g.person_id = m.person_id
     WHERE m.person_id = $1
     GROUP BY m.id, m.person_id, p.out_name, p.out_email, m.status, m.invited_until, m.invited_by,
              ib.out_name, m.account_created`,
    [personId],
  );
  const row = rows[0];
  return row === undefined ? null : toPerson(row);
}

function toPerson(r: PersonDbRow): PersonRow {
  return {
    membershipId: r.membership_id,
    personId: r.person_id,
    name: r.name,
    email: r.email,
    status: r.status,
    invitedUntil: r.invited_until,
    invitedBy: r.invited_by === null ? null : { personId: r.invited_by, name: r.invited_by_name },
    joinedWithCode: r.account_created,
    grants: r.grants,
  };
}

interface MemberDbRow {
  membership_id: string;
  person_id: string;
  subject: string;
  name: string;
  email: string | null;
  status: MembershipStatus;
  invitation_id: string | null;
  invited_until: Date | null;
  account_created: boolean;
  grants: GrantRow[];
}

const MEMBER_SELECT = `
  WITH people AS (SELECT * FROM app.tenant_people())
  SELECT m.id AS membership_id, m.person_id, p.out_subject AS subject, p.out_name AS name,
         p.out_email AS email, m.status, m.invitation_id, m.invited_until, m.account_created,
         ${GRANTS_JSON} AS grants
  FROM app.memberships m
  JOIN people p ON p.out_person_id = m.person_id
  LEFT JOIN app.role_grants g ON g.person_id = m.person_id`;
const MEMBER_GROUP = `
  GROUP BY m.id, m.person_id, p.out_subject, p.out_name, p.out_email, m.status, m.invitation_id,
           m.invited_until, m.account_created`;

function toMember(r: MemberDbRow): MemberRow {
  return {
    membershipId: r.membership_id,
    personId: r.person_id,
    subject: r.subject,
    name: r.name,
    email: r.email,
    status: r.status,
    invitationId: r.invitation_id,
    invitedUntil: r.invited_until,
    accountCreated: r.account_created,
    grants: r.grants,
  };
}

/** The tenant's member with this email (case-insensitive), if any. */
export async function memberByEmail(q: Query, email: string): Promise<MemberRow | null> {
  const rows = await q.query<MemberDbRow>(
    `${MEMBER_SELECT} WHERE lower(p.out_email) = lower($1) ${MEMBER_GROUP}`,
    [email],
  );
  const row = rows[0];
  return row === undefined ? null : toMember(row);
}

/** The tenant's member with this person ID, if any. */
export async function memberById(q: Query, personId: string): Promise<MemberRow | null> {
  const rows = await q.query<MemberDbRow>(
    `${MEMBER_SELECT} WHERE m.person_id = $1 ${MEMBER_GROUP}`,
    [personId],
  );
  const row = rows[0];
  return row === undefined ? null : toMember(row);
}

/** The membership with this ID, without a lock (a read-only transaction may use it). */
export async function membershipById(q: Query, membershipId: string): Promise<MemberRow | null> {
  const rows = await q.query<MemberDbRow>(`${MEMBER_SELECT} WHERE m.id = $1 ${MEMBER_GROUP}`, [
    membershipId,
  ]);
  const row = rows[0];
  return row === undefined ? null : toMember(row);
}

/**
 * The membership with this ID, locked for the rest of the transaction. A lock
 * counts as a change, so the transaction must also queue an audit entry.
 */
export async function membershipForUpdate(
  q: Query,
  membershipId: string,
): Promise<MemberRow | null> {
  const locked = await q.query<{ id: string }>(
    "SELECT id FROM app.memberships WHERE id = $1 FOR UPDATE",
    [membershipId],
  );
  if (locked.length === 0) return null;
  const rows = await q.query<MemberDbRow>(`${MEMBER_SELECT} WHERE m.id = $1 ${MEMBER_GROUP}`, [
    membershipId,
  ]);
  const row = rows[0];
  return row === undefined ? null : toMember(row);
}

export interface ExpiredInvitation {
  membershipId: string;
  personId: string;
  subject: string;
  email: string | null;
  invitationId: string;
  invitedUntil: Date;
}

/**
 * Invitations for accounts created by this tenant that expired before `now` and
 * whose code the repair step has not voided yet (§8 step 1).
 */
export async function expiredInvitations(q: Query, now: Date): Promise<ExpiredInvitation[]> {
  const rows = await q.query<{
    membership_id: string;
    person_id: string;
    subject: string;
    email: string | null;
    invitation_id: string;
    invited_until: Date;
  }>(
    `SELECT m.id AS membership_id, m.person_id, p.out_subject AS subject, p.out_email AS email,
            m.invitation_id, m.invited_until
     FROM app.memberships m JOIN app.tenant_people() p ON p.out_person_id = m.person_id
     WHERE m.status = 'invited' AND m.account_created AND m.code_voided_at IS NULL
       AND m.invited_until < $1
     ORDER BY m.invited_until, m.id`,
    [now],
  );
  return rows.map((r) => ({
    membershipId: r.membership_id,
    personId: r.person_id,
    subject: r.subject,
    email: r.email,
    invitationId: r.invitation_id,
    invitedUntil: r.invited_until,
  }));
}

/** A new `invited` membership (§4 step 3); returns its ID. */
export async function insertInvitedMembership(
  q: Query,
  m: {
    personId: string;
    invitationId: string;
    invitedUntil: Date;
    invitedBy: string;
    accountCreated: boolean;
  },
): Promise<string> {
  const rows = await q.query<{ id: string }>(
    `INSERT INTO app.memberships
       (tenant_id, person_id, status, invitation_id, invited_until, invited_by, account_created)
     VALUES (app.current_tenant(), $1, 'invited', $2, $3, $4, $5)
     RETURNING id`,
    [m.personId, m.invitationId, m.invitedUntil, m.invitedBy, m.accountCreated],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("membership insert returned no row");
  return id;
}

/**
 * Adds a grant unless an identical one exists; answers the grant and whether
 * it was created (an identical grant answers 200, a new one 201).
 */
export async function insertGrant(
  q: Query,
  personId: string,
  role: TenantRole,
  siteId: string | null,
): Promise<{ grant: GrantRow; created: boolean }> {
  const inserted = await q.query<{ id: string }>(
    `INSERT INTO app.role_grants (tenant_id, person_id, role, site_id)
     VALUES (app.current_tenant(), $1, $2, $3)
     ON CONFLICT (tenant_id, person_id, role,
                  coalesce(site_id, '00000000-0000-0000-0000-000000000000'::uuid))
     DO NOTHING
     RETURNING id`,
    [personId, role, siteId],
  );
  const created = inserted[0]?.id;
  if (created !== undefined) return { grant: { grantId: created, role, siteId }, created: true };
  const existing = await q.query<{ id: string }>(
    `SELECT id FROM app.role_grants
     WHERE person_id = $1 AND role = $2 AND site_id IS NOT DISTINCT FROM $3::uuid`,
    [personId, role, siteId],
  );
  const id = existing[0]?.id;
  if (id === undefined) throw new Error("grant neither inserted nor found");
  return { grant: { grantId: id, role, siteId }, created: false };
}

/** Replaces all of a person's grants (an invitation's pending grants on reissue). */
export async function replacePendingGrants(
  q: Query,
  personId: string,
  grants: readonly { role: TenantRole; siteId: string | null }[],
): Promise<GrantRow[]> {
  await q.query("DELETE FROM app.role_grants WHERE person_id = $1", [personId]);
  const out: GrantRow[] = [];
  for (const g of grants) out.push((await insertGrant(q, personId, g.role, g.siteId)).grant);
  return out;
}
