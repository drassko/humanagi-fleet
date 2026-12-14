/**
 * Hash version 1 in TypeScript (F-05, Technical Plan §2), the verifier's own
 * implementation. The database computes the same bytes in app.audit_bytes_v1;
 * the shared vectors (test/fixtures/synthetic/hash-vectors.json) keep the two
 * identical.
 */
import { createHash } from "node:crypto";
import type { AuditRow } from "../db/index.js";

export interface HashInput {
  /** The tenant ID, or null for the platform chain. */
  chain: string | null;
  seq: bigint;
  recordedAtUs: bigint;
  actorKind: string;
  actorId: string | null;
  onBehalfOf: string | null;
  requestId: string;
  action: string;
  stage: string;
  correlatesSeq: bigint | null;
  targetKind: string;
  targetId: string | null;
  reason: string | null;
  /** `details::text` exactly as PostgreSQL returned it. */
  detailsText: string;
  prevHash: Buffer;
}

const PREFIX = Buffer.concat([Buffer.from("humanagi.audit.v1", "utf8"), Buffer.from([0])]);

/** One field: 0x00 when null, else 0x01, its length (4 bytes, big-endian), its bytes. */
function field(bytes: Buffer | null): Buffer {
  if (bytes === null) return Buffer.from([0]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([Buffer.from([1]), length, bytes]);
}

const text = (v: string | null) => (v === null ? null : Buffer.from(v, "utf8"));
const uuid = (v: string | null) => (v === null ? null : Buffer.from(v.replaceAll("-", ""), "hex"));
function int8(v: bigint | null): Buffer | null {
  if (v === null) return null;
  const b = Buffer.alloc(8);
  b.writeBigInt64BE(v);
  return b;
}

export function bytesV1(row: HashInput): Buffer {
  return Buffer.concat([
    PREFIX,
    row.prevHash,
    field(uuid(row.chain)),
    field(int8(row.seq)),
    field(int8(row.recordedAtUs)),
    field(text(row.actorKind)),
    field(uuid(row.actorId)),
    field(uuid(row.onBehalfOf)),
    field(text(row.requestId)),
    field(text(row.action)),
    field(text(row.stage)),
    field(int8(row.correlatesSeq)),
    field(text(row.targetKind)),
    field(uuid(row.targetId)),
    field(text(row.reason)),
    field(text(row.detailsText)),
  ]);
}

export function hashV1(row: HashInput): Buffer {
  return createHash("sha256").update(bytesV1(row)).digest();
}

/** The hash input of a stored row (its stored prev_hash) in a given chain. */
export function hashInputOf(chain: string | null, row: AuditRow): HashInput {
  return {
    chain,
    seq: row.seq,
    recordedAtUs: row.recordedAtUs,
    actorKind: row.actorKind,
    actorId: row.actorId,
    onBehalfOf: row.onBehalfOf,
    requestId: row.requestId,
    action: row.action,
    stage: row.stage,
    correlatesSeq: row.correlatesSeq,
    targetKind: row.targetKind,
    targetId: row.targetId,
    reason: row.reason,
    detailsText: row.detailsText,
    prevHash: row.prevHash,
  };
}
