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
  type AuditTail,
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
  isStaleLeaseError,
  isTenantContextError,
  TenantContextMissing,
  TransactionControlRefused,
} from "./errors.js";
export { isUuid } from "./uuid.js";
export {
  actionSpec,
  AUDIT_ACTIONS,
  isAuditAction,
  OUTCOME_STAGES,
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
  dueCommands,
  type DueCommand,
  notificationQueueUsage,
  openDedicatedClient,
  pruneTelemetry,
  resetPresence,
  writePresence,
  writeTelemetry,
  type TelemetryRow,
  type CurrentCertificate,
  type DedicatedClient,
  type PresenceChange,
  type PresenceOptions,
  type SupportedCommand,
} from "./robot-link.js";
export {
  abandonedCaptures,
  acceptManifest,
  captureObjectKey,
  commitCaptureFile,
  manifestObjectKey,
  openUpload,
  receivingUploads,
  recordChunk,
  recordRefusal,
  resetUpload,
  stagingPrefix,
  storedChunks,
  sweepStale,
  type ManifestResult,
  type OpenedUpload,
  type RecordedReason,
  type Scope,
  type UploadCapture,
} from "./ingest.js";
export { enqueue, MAX_JOB_DATA_BYTES, type EnqueueOptions } from "./jobs.js";
