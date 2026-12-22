"""humanagi_db against the real database (F-20a item 37).

Fail-closed, cross-tenant reads, enqueue rolling back with its transaction,
the statement guard keeping the transaction open, the prepared-statement
guard, the audit check, a job's whole life from Python, and TLS 1.3.
"""

from __future__ import annotations

import json
import uuid
from typing import Any

import psycopg
import pytest
from psycopg import errors
from psycopg_pool import ConnectionPool

from humanagi_db import (
    ActionSpec,
    AuditEntry,
    AuditMissing,
    JobClient,
    StaleLease,
    TenantContext,
    TenantDb,
    TenantQuery,
    TransactionControlRefused,
)
from humanagi_db.tenant import run_statement

SEED = "test fixture seed"
ACTIONS = {"maps.import.requested": ActionSpec("map_import", ("requested",))}


def ctx(tenant_id: str) -> TenantContext:
    return TenantContext(tenant_id, f"test-{uuid.uuid4()}")


def enqueue(db: TenantDb, tenant_id: str, queue: str, data: dict[str, Any]) -> str:
    job_id = db.tx(
        ctx(tenant_id),
        lambda q: q.enqueue(queue, data),  # type: ignore[arg-type]
        audit_exempt=SEED,
    )
    assert job_id is not None
    return job_id


def slot(superuser: psycopg.Connection[Any], job_id: str) -> dict[str, Any] | None:
    with superuser.cursor(row_factory=psycopg.rows.dict_row) as cur:
        cur.execute(
            "SELECT state, attempts, dead_reason FROM app.job_slots WHERE id = %s", (job_id,)
        )
        return cur.fetchone()


# Fail-closed --------------------------------------------------------------------


def test_the_login_cannot_read_the_job_tables(pool: ConnectionPool[Any]) -> None:
    with pool.connection() as conn:
        for sql in ("SELECT * FROM app.jobs", "SELECT * FROM app.job_slots"):
            with pytest.raises(errors.InsufficientPrivilege):
                conn.execute(sql)


def test_the_login_cannot_call_the_tenant_job_functions(pool: ConnectionPool[Any]) -> None:
    with pool.connection() as conn, pytest.raises(errors.InsufficientPrivilege):
        conn.execute("SELECT app.job_payload(%s, %s)", (str(uuid.uuid4()), str(uuid.uuid4())))


def test_the_tenant_role_without_a_tenant_is_refused(pool: ConnectionPool[Any]) -> None:
    with pool.connection() as conn:
        conn.execute("BEGIN; SET LOCAL ROLE humanagi_worker_rw")
        try:
            with pytest.raises(errors.RaiseException) as caught:
                conn.execute(
                    "SELECT app.job_payload(%s, %s)", (str(uuid.uuid4()), str(uuid.uuid4()))
                )
            assert caught.value.diag.message_hint == "humanagi:tenant-context"
        finally:
            conn.execute("ROLLBACK")


# Cross-tenant ------------------------------------------------------------------------


def test_a_job_of_tenant_a_reads_only_a_rows(
    pool: ConnectionPool[Any], tenants: dict[str, str], queue: str
) -> None:
    db = TenantDb(pool)
    for key in ("A", "B"):
        db.tx(
            ctx(tenants[key]),
            lambda q, key=key: q.query(  # type: ignore[misc]
                "INSERT INTO app.zz_test_job_results (tenant_id, job_id, echoed) "
                "VALUES (app.current_tenant(), %s, %s::jsonb)",
                (str(uuid.uuid4()), json.dumps({"tenant": key})),
            ),
            audit_exempt=SEED,
        )
    enqueue(db, tenants["A"], queue, {"n": 1})
    client = JobClient(pool, db)
    job = client.claim([queue])
    assert job is not None and job.tenant_id == tenants["A"]

    def read(q: TenantQuery) -> list[str]:
        rows = q.query("SELECT DISTINCT tenant_id::text AS t FROM app.zz_test_job_results")
        return [r["t"] for r in rows]

    assert db.tx(job.context(), read, read_only=True) == [tenants["A"]]
    client.release(job)


def test_a_job_of_tenant_b_is_invisible_in_tenant_a(
    pool: ConnectionPool[Any], tenants: dict[str, str], queue: str
) -> None:
    db = TenantDb(pool)
    enqueue(db, tenants["B"], queue, {"n": 1})
    client = JobClient(pool, db)
    job = client.claim([queue])
    assert job is not None and job.tenant_id == tenants["B"]
    # B's job, with B's own token, read in A's context: refused as stale.
    with pytest.raises(StaleLease):
        db.tx(ctx(tenants["A"]), lambda q: client.payload(q, job), read_only=True)
    client.release(job)


# Enqueue and the transaction -----------------------------------------------------------


def test_a_job_added_from_python_is_gone_after_a_rollback(
    pool: ConnectionPool[Any],
    superuser: psycopg.Connection[Any],
    tenants: dict[str, str],
    queue: str,
) -> None:
    added: list[str] = []

    def fn(q: TenantQuery) -> None:
        job_id = q.enqueue(queue, {"n": 1})  # type: ignore[arg-type]
        assert job_id is not None
        added.append(job_id)
        raise KeyError("roll back")

    with pytest.raises(KeyError):
        TenantDb(pool).tx(ctx(tenants["A"]), fn, audit_exempt=SEED)
    assert added and slot(superuser, added[0]) is None


def test_a_duplicate_unique_key_returns_none(
    pool: ConnectionPool[Any], tenants: dict[str, str], queue: str
) -> None:
    def twice(q: TenantQuery) -> tuple[str | None, str | None]:
        first = q.enqueue(queue, {}, unique_key="k")  # type: ignore[arg-type]
        return first, q.enqueue(queue, {}, unique_key="k")  # type: ignore[arg-type]

    first, second = TenantDb(pool).tx(ctx(tenants["A"]), twice, audit_exempt=SEED)
    assert first is not None and second is None


def test_the_transaction_stays_open_after_a_refused_commit(
    pool: ConnectionPool[Any],
    superuser: psycopg.Connection[Any],
    tenants: dict[str, str],
) -> None:
    job_id = str(uuid.uuid4())

    def fn(q: TenantQuery) -> None:
        q.query(
            "INSERT INTO app.zz_test_job_results (tenant_id, job_id) "
            "VALUES (app.current_tenant(), %s)",
            (job_id,),
        )
        with pytest.raises(TransactionControlRefused):
            q.query("SELECT 1; COMMIT")
        # Still inside the same transaction: the row is visible here …
        assert q.query("SELECT 1 FROM app.zz_test_job_results WHERE job_id = %s", (job_id,))
        raise KeyError("roll back")

    with pytest.raises(KeyError):
        TenantDb(pool).tx(ctx(tenants["A"]), fn, audit_exempt=SEED)
    # … and gone after the rollback, so nothing was committed.
    rows = superuser.execute(
        "SELECT count(*) FROM app.zz_test_job_results WHERE job_id = %s", (job_id,)
    ).fetchone()
    assert rows == (0,)


def test_postgres_refuses_two_commands_in_a_prepared_statement(pool: ConnectionPool[Any]) -> None:
    """The second guard, below the ';' check: parameterless statements are prepared."""
    with pool.connection() as conn, pytest.raises(psycopg.errors.SyntaxError):
        run_statement(conn, "SELECT 1; SELECT 2", ())


# The audit check ------------------------------------------------------------------------


def test_a_write_without_an_audit_row_is_rolled_back(
    pool: ConnectionPool[Any], superuser: psycopg.Connection[Any], tenants: dict[str, str]
) -> None:
    job_id = str(uuid.uuid4())
    with pytest.raises(AuditMissing):
        TenantDb(pool).tx(
            ctx(tenants["A"]),
            lambda q: q.query(
                "INSERT INTO app.zz_test_job_results (tenant_id, job_id) "
                "VALUES (app.current_tenant(), %s)",
                (job_id,),
            ),
        )
    rows = superuser.execute(
        "SELECT count(*) FROM app.zz_test_job_results WHERE job_id = %s", (job_id,)
    ).fetchone()
    assert rows == (0,)


def test_a_queued_audit_row_is_appended_with_the_request_id(
    pool: ConnectionPool[Any], superuser: psycopg.Connection[Any], tenants: dict[str, str]
) -> None:
    context = ctx(tenants["A"])
    target = str(uuid.uuid4())

    def fn(q: TenantQuery) -> None:
        q.query(
            "INSERT INTO app.zz_test_job_results (tenant_id, job_id) "
            "VALUES (app.current_tenant(), %s)",
            (target,),
        )
        q.audit(
            AuditEntry(
                "maps.import.requested",
                "map_import",
                target,
                stage="requested",
                details={"job_id": target},
            )
        )

    TenantDb(pool).tx(context, fn, actions=ACTIONS)
    row = superuser.execute(
        "SELECT action, actor_kind, request_id, target_id::text FROM app.audit_events "
        "WHERE tenant_id = %s ORDER BY seq DESC LIMIT 1",
        (tenants["A"],),
    ).fetchone()
    assert row == ("maps.import.requested", "system", context.request_id, target)


# A job's life from Python ----------------------------------------------------------------


def test_claim_payload_complete(
    pool: ConnectionPool[Any],
    superuser: psycopg.Connection[Any],
    tenants: dict[str, str],
    queue: str,
) -> None:
    db = TenantDb(pool)
    job_id = enqueue(db, tenants["A"], queue, {"hello": "world"})
    client = JobClient(pool, db)
    job = client.claim([queue])
    assert job is not None and (job.job_id, job.attempt) == (job_id, 1)
    assert db.tx(job.context(), lambda q: client.payload(q, job), read_only=True) == {
        "hello": "world"
    }
    client.extend(job)
    db.tx(job.context(), lambda q: client.complete(q, job), audit_exempt="test queue")
    assert slot(superuser, job_id) == {"state": "completed", "attempts": 1, "dead_reason": None}
    state = db.tx(job.context(), lambda q: client.state(q, job_id), read_only=True)
    assert state is not None and state.state == "completed"


def test_a_released_job_cannot_be_completed_and_its_attempt_is_refunded(
    pool: ConnectionPool[Any],
    superuser: psycopg.Connection[Any],
    tenants: dict[str, str],
    queue: str,
) -> None:
    db = TenantDb(pool)
    job_id = enqueue(db, tenants["A"], queue, {})
    client = JobClient(pool, db)
    job = client.claim([queue])
    assert job is not None
    client.release(job)
    with pytest.raises(StaleLease):
        db.tx(job.context(), lambda q: client.complete(q, job), audit_exempt="test queue")
    assert slot(superuser, job_id) == {"state": "queued", "attempts": 0, "dead_reason": None}


def test_a_permanent_failure_is_dead_with_its_error(
    pool: ConnectionPool[Any],
    superuser: psycopg.Connection[Any],
    tenants: dict[str, str],
    queue: str,
) -> None:
    db = TenantDb(pool)
    job_id = enqueue(db, tenants["A"], queue, {})
    client = JobClient(pool, db)
    job = client.claim([queue])
    assert job is not None
    client.fail(job, "PermanentFailure: bad_payload", permanent=True)
    assert slot(superuser, job_id) == {"state": "dead", "attempts": 1, "dead_reason": "permanent"}
    error = superuser.execute("SELECT last_error FROM app.jobs WHERE id = %s", (job_id,)).fetchone()
    assert error == ("PermanentFailure: bad_payload",)


def test_cleanup_and_stats_run_as_the_login(pool: ConnectionPool[Any]) -> None:
    client = JobClient(pool)
    summary = client.cleanup()
    assert summary.get("skipped") is True or "deleted" in summary
    assert isinstance(client.stats(), list)


# TLS ---------------------------------------------------------------------------------------


def test_the_worker_connects_with_tls_1_3(pool: ConnectionPool[Any]) -> None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
        ).fetchone()
    assert row == (True, "TLSv1.3")
