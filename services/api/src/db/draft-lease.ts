/**
 * The draft lease shared by map drafts (F-15a §3) and route drafts (F-17a TP §4):
 * one holder at a time, renewed by the client, lapsing after LEASE_S, taken over
 * by a tenant admin with a higher fencing number so the previous holder's saves
 * are refused. Everything specific to a kind of draft (its row, its closed state,
 * its "is it still current" check, its audit details) comes from the spec; the
 * checks run in the order the map editor used before the extraction.
 */
import type { AuditAction } from "@humanagi/db";
import type { Grant } from "@humanagi/shared/access";
import { ProblemError, type ProblemSlug } from "../plugins/problem.js";
import type { Query } from "./audited-tx.js";

/** Renewed every 30 s by the client, lapsing after 2 minutes (F-15a §3). */
export const LEASE_S = 120;

/** The lease fields every draft row carries. */
export interface LeaseRow {
  holder_id: string | null;
  holder_name: string | null;
  fencing: number;
  lease_expires_at: Date | null;
  lease_live: boolean;
  state: string;
}

export interface LeaseSpec<Row extends LeaseRow> {
  /** The draft table, e.g. `app.map_drafts`; a constant, never input. */
  table: string;
  /** The column the key matches, e.g. `map_id`. */
  keyColumn: string;
  /** The function that takes the lease and returns the new fencing number. */
  takeFunction: string;
  takenOverAction: AuditAction;
  targetKind: string;
  readRow(q: Query, key: string, lock: boolean): Promise<Row | null>;
  /** The problem a closed draft answers, with its detail. */
  closedProblem: { slug: ProblemSlug; detail: string };
  /** States in which nobody may take the draft over (refused `draft-publishing`). */
  blockedStates: readonly string[];
  /** Runs first in a take-over; maps check that the Map is still the site's current one. */
  requireCurrent?(q: Query, siteId: string, key: string): Promise<void>;
  /** The detail of a missing draft, e.g. "The map has no draft." */
  notFoundDetail: string;
  auditDetails(row: Row, extra: { siteId: string; fencing: number }): Record<string, unknown>;
}

/** Takes the lease for a person and returns the new fencing number. */
export async function take<Row extends LeaseRow>(
  spec: LeaseSpec<Row>,
  q: Query,
  key: string,
  personId: string,
): Promise<number> {
  const rows = await q.query<{ f: number }>(`SELECT ${spec.takeFunction}($1, $2) AS f`, [
    key,
    personId,
  ]);
  return rows[0]?.f ?? 0;
}

/** The holder's own checks on a locked draft row, in the order a client can act on. */
export function requireHolder<Row extends LeaseRow>(
  spec: LeaseSpec<Row>,
  row: Row | null,
  personId: string,
  fencing: number,
): Row {
  if (row === null) throw new ProblemError("not-found", spec.notFoundDetail);
  if (row.state === "closed") {
    throw new ProblemError(spec.closedProblem.slug, spec.closedProblem.detail);
  }
  if (row.fencing !== fencing) {
    throw new ProblemError("draft-taken-over", "Someone else took over the draft.");
  }
  if (row.holder_id !== personId || !row.lease_live) {
    throw new ProblemError("lease-required", "Your hold on the draft lapsed. Take it again.");
  }
  return row;
}

/** Renews the holder's lease; lease-required otherwise. */
export async function renewLease<Row extends LeaseRow>(
  spec: LeaseSpec<Row>,
  q: Query,
  key: string,
  personId: string,
  fencing: number,
): Promise<{ leaseExpiresAt: string }> {
  requireHolder(spec, await spec.readRow(q, key, true), personId, fencing);
  const rows = await q.query<{ until: Date }>(
    `UPDATE ${spec.table} SET lease_expires_at = now() + make_interval(secs => $2), updated_at = now()
     WHERE ${spec.keyColumn} = $1 RETURNING lease_expires_at AS until`,
    [key, LEASE_S],
  );
  return { leaseExpiresAt: (rows[0]?.until ?? new Date()).toISOString() };
}

/**
 * Takes the draft: a live lease held by someone else only for a tenant admin;
 * never in a blocked state. The fencing number goes up, so the previous
 * holder's saves are refused. Audited.
 */
export async function takeOver<Row extends LeaseRow>(
  spec: LeaseSpec<Row>,
  q: Query,
  siteId: string,
  key: string,
  personId: string,
  grants: readonly Grant[],
): Promise<{ fencing: number; leaseExpiresAt: string }> {
  if (spec.requireCurrent !== undefined) await spec.requireCurrent(q, siteId, key);
  const row = await spec.readRow(q, key, true);
  if (row === null) throw new ProblemError("not-found", spec.notFoundDetail);
  if (spec.blockedStates.includes(row.state)) {
    throw new ProblemError("draft-publishing", "The draft is being published.");
  }
  const heldByOther = row.lease_live && row.holder_id !== null && row.holder_id !== personId;
  if (heldByOther && !grants.some((g) => g.role === "tenant_admin")) {
    throw new ProblemError(
      "forbidden",
      `${row.holder_name ?? "Someone"} holds the draft. A tenant admin can take it over.`,
    );
  }
  const fencing = await take(spec, q, key, personId);
  q.audit({
    action: spec.takenOverAction,
    target: { kind: spec.targetKind, id: key },
    details: spec.auditDetails(row, { siteId, fencing }),
  });
  const after = await spec.readRow(q, key, false);
  return { fencing, leaseExpiresAt: after?.lease_expires_at?.toISOString() ?? "" };
}
