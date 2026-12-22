"""The tenant entry point for Python services (F-20a, ADR-0051).

`TenantDb.tx` does what `tx` in `packages/db/src/core.ts` does (Technical Plan
§3 of the F-20a design): it opens a transaction, switches to the tenant role,
sets the tenant, the request and the system actor for that transaction alone,
runs the caller's function, checks that a change has an audit row, appends the
queued audit rows last and commits. `SET LOCAL ROLE` ends with the
transaction, so a pooled connection is back to the login, with no access to
tenant tables, as soon as the transaction ends.

The statements are module constants so the contract test can compare them
with core.ts. The audit check differs on purpose: besides a queued entry, a
rise of the tenant's audit chain head also counts, which covers a row written
by a database function the transaction called (ADR-0051).
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, TypeVar

import psycopg
from psycopg.rows import dict_row

from humanagi_db.audit import ActionSpec, AuditEntry, check_entry, is_uuid
from humanagi_db.errors import (
    AuditMissing,
    AuditWriteFailed,
    CommitOutcomeUnknown,
    ReadOnlyViolated,
    TenantContextMissing,
    TransactionControlRefused,
)
from humanagi_db.queues import QueueName

T = TypeVar("T")

WORKER_TENANT_ROLE = "humanagi_worker_rw"
"""The tenant role the worker's login switches to (ADR-0051)."""

_ROLE = re.compile(r"^[a-z_][a-z0-9_]*$")


def tx_prelude(tenant_role: str) -> str:
    """The first statement of every tenant transaction (`txPrelude` in core.ts)."""
    if not _ROLE.match(tenant_role):
        raise ValueError(f"Not a role name: {tenant_role}")
    return f"BEGIN; SET LOCAL ROLE {tenant_role}"


TX_PRELUDE = tx_prelude(WORKER_TENANT_ROLE)
TX_CONTEXT = (
    "SELECT set_config('app.tenant_id', %s, true), set_config('app.request_id', %s, true), "
    "set_config('app.person_id', %s, true), set_config('app.actor_kind', %s, true), "
    "set_config('app.actor_id', %s, true), set_config('app.on_behalf_of', '', true)"
)
APPEND = (
    "SELECT out_seq::text AS seq "
    "FROM app.audit_append(%s, %s, %s::bigint, %s, %s::uuid, %s, %s::jsonb)"
)
HEAD_SEQ = "SELECT app.audit_head_seq()::text AS seq"
WROTE = "SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS wrote"
ENQUEUE = "SELECT app.job_enqueue(%s, %s::jsonb, %s::jsonb) AS id"

MAX_JOB_DATA_BYTES = 65_536
"""The largest job payload, as serialised JSON (`app.jobs.data`)."""

REQUEST_ID_MAX_CHARS = 128

# The statement guard ---------------------------------------------------------

TRANSACTION_CONTROL = frozenset(
    {"BEGIN", "START", "COMMIT", "END", "ROLLBACK", "ABORT", "SAVEPOINT", "RELEASE", "PREPARE"}
)
"""The first keywords `query` refuses (`TRANSACTION_CONTROL` in audited-tx.ts)."""

_WORD = re.compile(r"[A-Za-z_]+")
_DOLLAR_TAG = re.compile(r"\$([A-Za-z_][A-Za-z0-9_]*)?\$")


def first_keyword(sql: str) -> str:
    """The first keyword, upper-cased, after whitespace, comments and opening parentheses."""
    i = 0
    n = len(sql)
    while True:
        while i < n and (sql[i].isspace() or sql[i] == "("):
            i += 1
        if sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end == -1 else end + 1
        elif sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            i = n if end == -1 else end + 2
        else:
            break
    match = _WORD.match(sql, i)
    return match.group(0).upper() if match else ""


def has_statement_separator(sql: str) -> bool:
    """True if `sql` has a `;` outside string literals, quoted names and comments.

    An unterminated literal or comment also counts, so text the scanner cannot
    follow is refused rather than trusted.
    """
    i = 0
    n = len(sql)
    while i < n:
        c = sql[i]
        if c == ";":
            return True
        if c == "'":
            # A standard string, or an escape string (E'...') when preceded by E.
            escapes = i > 0 and sql[i - 1] in "eE" and (i < 2 or not _is_word_char(sql[i - 2]))
            i += 1
            while True:
                if i >= n:
                    return True
                if escapes and sql[i] == "\\":
                    i += 2
                    continue
                if sql[i] == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
        elif c == '"':
            end = sql.find('"', i + 1)
            while end != -1 and end + 1 < n and sql[end + 1] == '"':
                end = sql.find('"', end + 2)
            if end == -1:
                return True
            i = end + 1
        elif sql.startswith("--", i):
            end = sql.find("\n", i)
            i = n if end == -1 else end + 1
        elif sql.startswith("/*", i):
            depth = 1
            i += 2
            while depth > 0:
                if i >= n:
                    return True
                if sql.startswith("/*", i):
                    depth += 1
                    i += 2
                elif sql.startswith("*/", i):
                    depth -= 1
                    i += 2
                else:
                    i += 1
        elif c == "$" and (i == 0 or not _is_word_char(sql[i - 1])):
            match = _DOLLAR_TAG.match(sql, i)
            if match is None:
                i += 1
                continue
            tag = match.group(0)
            end = sql.find(tag, match.end())
            if end == -1:
                return True
            i = end + len(tag)
        else:
            i += 1
    return False


def _is_word_char(c: str) -> bool:
    return c.isalnum() or c == "_"


def guard_statement(sql: str) -> None:
    """Refuses transaction control and a second statement (TransactionControlRefused)."""
    if first_keyword(sql) in TRANSACTION_CONTROL:
        raise TransactionControlRefused(
            "Transaction control belongs to TenantDb.tx; handler code cannot run it"
        )
    if has_statement_separator(sql):
        raise TransactionControlRefused("One statement per query: ';' is refused")


# The transaction ---------------------------------------------------------------


@dataclass(frozen=True)
class TenantContext:
    """The tenant and request of a transaction. The actor is always `system` (a job)."""

    tenant_id: str
    request_id: str

    def __post_init__(self) -> None:
        if not is_uuid(self.tenant_id):
            raise TenantContextMissing("Tenant ID missing or not a UUID")
        if not isinstance(self.request_id, str) or not (
            1 <= len(self.request_id) <= REQUEST_ID_MAX_CHARS
        ):
            raise TenantContextMissing(f"Request ID must be 1 to {REQUEST_ID_MAX_CHARS} characters")


Row = dict[str, Any]


def run_statement(
    conn: psycopg.Connection[Any], sql: str, params: Sequence[Any] | None = None
) -> list[Row]:
    """Runs one statement on `conn` and returns its rows as dicts.

    psycopg sends a statement without parameters over the simple protocol,
    which runs several statements in one call. Those are prepared instead:
    PostgreSQL refuses to prepare more than one command. A statement with
    parameters already goes over the extended protocol.
    """
    with conn.cursor(row_factory=dict_row) as cur:
        if params is None:
            cur.execute(sql)
        else:
            cur.execute(sql, tuple(params), prepare=True if len(params) == 0 else None)
        return cur.fetchall() if cur.description is not None else []


class TenantQuery:
    """What a transaction's function may do: queries, audit entries and jobs.

    Nothing here controls the transaction. Every query takes a parameter
    tuple, so a literal `%` in SQL is written `%%`.
    """

    def __init__(
        self,
        conn: psycopg.Connection[Any],
        actions: Mapping[str, ActionSpec],
        read_only: bool,
    ) -> None:
        self._conn = conn
        self._actions = actions
        self._read_only = read_only
        self._queued: list[AuditEntry] = []
        self._open = True

    def query(self, sql: str, params: Sequence[Any] = ()) -> list[Row]:
        """Runs one parameterised statement and returns its rows."""
        self._check_open()
        guard_statement(sql)
        return run_statement(self._conn, sql, params)

    def audit(self, entry: AuditEntry) -> None:
        """Queues an audit row, appended just before COMMIT."""
        self._check_open()
        if self._read_only:
            raise ReadOnlyViolated("A read-only transaction cannot write an audit row")
        self._queued.append(check_entry(entry, self._actions))

    def enqueue(
        self,
        queue: QueueName,
        data: Mapping[str, Any],
        *,
        unique_key: str | None = None,
        expire_in_seconds: int | None = None,
    ) -> str | None:
        """Adds a job in this transaction; returns its ID, or None for a duplicate unique key."""
        opts: dict[str, Any] = {}
        if unique_key is not None:
            if not isinstance(unique_key, str) or not 1 <= len(unique_key) <= 200:
                raise ValueError("unique_key must be 1 to 200 characters")
            opts["uniqueKey"] = unique_key
        if expire_in_seconds is not None:
            if type(expire_in_seconds) is not int or not 60 <= expire_in_seconds <= 604_800:
                raise ValueError("expire_in_seconds must be a whole number from 60 to 604800")
            opts["expireInSeconds"] = expire_in_seconds
        if not isinstance(data, Mapping):
            raise ValueError("job data must be a mapping")
        payload = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
        if len(payload.encode("utf-8")) > MAX_JOB_DATA_BYTES:
            raise ValueError(f"job data exceeds {MAX_JOB_DATA_BYTES} bytes")
        rows = self.query(ENQUEUE, (queue, payload, json.dumps(opts)))
        job_id = rows[0]["id"] if rows else None
        return None if job_id is None else str(job_id)

    def _check_open(self) -> None:
        if not self._open:
            raise RuntimeError("Query used after its transaction ended")


class TenantDb:
    """Opens tenant transactions on a pool whose login may switch to `tenant_role`."""

    def __init__(self, pool: Any, tenant_role: str = WORKER_TENANT_ROLE) -> None:
        self._pool = pool
        self._prelude = tx_prelude(tenant_role)

    def tx(
        self,
        ctx: TenantContext,
        fn: Callable[[TenantQuery], T],
        *,
        audit_exempt: str | None = None,
        read_only: bool = False,
        actions: Mapping[str, ActionSpec] | None = None,
    ) -> T:
        """Runs `fn` in one tenant transaction and commits it.

        `actions` are the audit actions `fn` may queue. A change needs an audit
        row (queued, or written by a function the transaction called) unless
        `audit_exempt` names a fixed reason. With `read_only=True`, a write
        raises ReadOnlyViolated and the transaction rolls back.
        """
        if not isinstance(ctx, TenantContext):
            raise TenantContextMissing("No tenant context")
        if audit_exempt is not None and audit_exempt.strip() == "":
            raise ValueError("audit_exempt needs a reason")
        conn = self._pool.getconn()
        q = TenantQuery(conn, actions or {}, read_only)
        discard = False
        committing = False
        try:
            run_statement(conn, self._prelude)
            run_statement(conn, TX_CONTEXT, (ctx.tenant_id, ctx.request_id, "", "system", ""))
            head_before = run_statement(conn, HEAD_SEQ, ())[0]["seq"]
            value = fn(q)
            q._open = False

            wrote = bool(run_statement(conn, WROTE, ())[0]["wrote"])
            if read_only and wrote:
                raise ReadOnlyViolated("A read-only transaction wrote or locked a row")
            if wrote and not q._queued and audit_exempt is None:
                head_after = run_statement(conn, HEAD_SEQ, ())[0]["seq"]
                if int(head_after) <= int(head_before):
                    raise AuditMissing("The transaction changed data without an audit entry")

            for entry in q._queued:
                try:
                    run_statement(
                        conn,
                        APPEND,
                        (
                            entry.action,
                            entry.stage,
                            None if entry.correlates_seq is None else str(entry.correlates_seq),
                            entry.target_kind,
                            entry.target_id,
                            entry.reason,
                            json.dumps(dict(entry.details), separators=(",", ":")),
                        ),
                    )
                except psycopg.Error as err:
                    raise AuditWriteFailed("The audit entry could not be written") from err

            committing = True
            try:
                run_statement(conn, "COMMIT")
            except psycopg.Error as err:
                if isinstance(err, psycopg.OperationalError) or conn.broken:
                    raise CommitOutcomeUnknown("The connection failed during COMMIT") from err
                raise
            return value
        except BaseException:
            q._open = False
            if committing:
                discard = True
            else:
                try:
                    run_statement(conn, "ROLLBACK")
                except Exception:
                    # The connection is unusable; it is closed instead of reused.
                    discard = True
            raise
        finally:
            q._open = False
            if discard:
                conn.close()
            self._pool.putconn(conn)
