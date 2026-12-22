"""humanagi_db: the database entry point for Python services (F-20a, ADR-0051).

The Python twin of `@humanagi/db` (`packages/db/src`): tenant transactions with
the audit check, adding and running jobs (ADR-0050), and timed loops.
"""

from humanagi_db.audit import ActionSpec, AuditEntry, check_entry
from humanagi_db.connection import connect_pool
from humanagi_db.errors import (
    AuditEntryInvalid,
    AuditMissing,
    AuditWriteFailed,
    CommitOutcomeUnknown,
    ReadOnlyViolated,
    StaleLease,
    TenantContextMissing,
    TransactionControlRefused,
)
from humanagi_db.jobs import (
    JOB_BOOKKEEPING,
    ClaimedJob,
    JobClient,
    JobState,
    job_cleanup,
    job_stats,
)
from humanagi_db.loops import Loop, LoopRunner, LoopTick
from humanagi_db.queues import QUEUE_NAMES, QueueName
from humanagi_db.tenant import MAX_JOB_DATA_BYTES, TenantContext, TenantDb, TenantQuery

__all__ = [
    "JOB_BOOKKEEPING",
    "MAX_JOB_DATA_BYTES",
    "QUEUE_NAMES",
    "ActionSpec",
    "AuditEntry",
    "AuditEntryInvalid",
    "AuditMissing",
    "AuditWriteFailed",
    "ClaimedJob",
    "CommitOutcomeUnknown",
    "JobClient",
    "JobState",
    "Loop",
    "LoopRunner",
    "LoopTick",
    "QueueName",
    "ReadOnlyViolated",
    "StaleLease",
    "TenantContext",
    "TenantContextMissing",
    "TenantDb",
    "TenantQuery",
    "TransactionControlRefused",
    "check_entry",
    "connect_pool",
    "job_cleanup",
    "job_stats",
]
