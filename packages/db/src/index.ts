/** @humanagi/db: the shared database entry point (ADR-0044). Server-only. */
export {
  connectionSettings,
  createCoreDb,
  txPrelude,
  type Actor,
  type CoreDb,
  type CoreDbOptions,
  type DbConnectionConfig,
  type TenantContext,
} from "./core.js";
export {
  firstKeyword,
  runAuditedTx,
  type AuditedTxSpec,
  type AuditRef,
  type Query,
  type TxOptions,
} from "./audited-tx.js";
export {
  AuditEntryInvalid,
  AuditMissing,
  AuditWriteFailed,
  CommitOutcomeUnknown,
  commitError,
  isConnectionError,
  isRetryableDbError,
  isTenantContextError,
  TenantContextMissing,
  TransactionControlRefused,
} from "./errors.js";
export { isUuid } from "./uuid.js";
export {
  actionSpec,
  AUDIT_ACTIONS,
  isAuditAction,
  STAGES,
  withTestActions,
  type ActionSpec,
  type AuditAction,
  type CommandSource,
  type Stage,
} from "./audit/actions.js";
export {
  checkEntry,
  DETAILS_MAX_BYTES,
  REASON_MAX_CHARS,
  type AuditEntry,
  type CheckedEntry,
} from "./audit/entry.js";
export {
  OUTCOME_ATTEMPTS,
  OutcomeUnrecorded,
  runOutsideEffect,
  type OutsideEffect,
  type OutsideEffectHooks,
  type TxRunner,
} from "./audit/outside-effect.js";
export { LiveTenantMismatch, PgLiveBus, type PgLiveBusOptions } from "./live-pg.js";
export {
  certificateList,
  DbError,
  openDedicatedClient,
  resetPresence,
  writePresence,
  type CurrentCertificate,
  type DedicatedClient,
  type PresenceChange,
  type PresenceOptions,
} from "./robot-link.js";
