"""The errors humanagi_db raises (F-20a, ADR-0051).

The names match @humanagi/db's (`packages/db/src/errors.ts`), so a log line
means the same thing whichever service wrote it.
"""

from __future__ import annotations


class TenantContextMissing(Exception):  # noqa: N818 - the name @humanagi/db uses
    """A transaction was opened without a valid tenant or request ID."""


class AuditEntryInvalid(Exception):  # noqa: N818
    """An audit entry failed its checks: a programming error."""


class AuditMissing(Exception):  # noqa: N818
    """A transaction changed data without an audit row; it was rolled back."""


class AuditWriteFailed(Exception):  # noqa: N818
    """An audit row could not be appended; the change was rolled back."""


class CommitOutcomeUnknown(Exception):  # noqa: N818
    """The connection failed during COMMIT: the change may or may not be saved."""


class TransactionControlRefused(Exception):  # noqa: N818
    """Handler code tried to control the transaction, or to send two statements."""


class ReadOnlyViolated(Exception):  # noqa: N818
    """A transaction opened with read_only=True wrote or locked a row."""


class StaleLease(Exception):  # noqa: N818
    """The job's lease token no longer holds: another worker took it over, or it was released.

    Raised for SQLSTATE P0001 with the hint `humanagi:stale-lease` (ADR-0050).
    """


STALE_LEASE_HINT = "humanagi:stale-lease"
