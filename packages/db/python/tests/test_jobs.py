"""JobClient with a fake connection (F-20a item 35)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest
from fakes import FakeConnection, FakePgError, FakePool

from humanagi_db import ClaimedJob, JobClient, StaleLease, TenantDb, job_stats
from humanagi_db import jobs as j
from humanagi_db import tenant as t

TENANT = "11111111-1111-4111-8111-111111111111"
JOB = "33333333-3333-4333-8333-333333333333"
TOKEN = "44444444-4444-4444-8444-444444444444"  # noqa: S105 - a lease token, synthetic
UNTIL = datetime(2026, 12, 22, 12, 0, tzinfo=UTC)
CLAIMED = ClaimedJob(JOB, TENANT, "test.echo", 1, TOKEN, UNTIL, "req-7")
STALE = FakePgError("P0001", "humanagi:stale-lease")


def claim_row(sql: str, params: Any) -> list[dict[str, Any]] | None:
    if sql != j.CLAIM:
        return None
    return [
        {
            "out_job_id": JOB,
            "out_tenant_id": TENANT,
            "out_queue": "test.echo",
            "out_attempt": 2,
            "out_lease_token": TOKEN,
            "out_lease_until": UNTIL,
            "out_correlation_id": "req-7",
        }
    ]


def test_claim_maps_the_out_columns_to_a_claimed_job() -> None:
    pool = FakePool(FakeConnection(responder=claim_row))
    job = JobClient(pool).claim(["test.echo", "test.fail"])
    assert job == ClaimedJob(JOB, TENANT, "test.echo", 2, TOKEN, UNTIL, "req-7")
    stmt = pool.conn.statements[0]
    assert stmt.sql == j.CLAIM and stmt.params == (["test.echo", "test.fail"],)
    # Outside any tenant: no transaction of its own.
    assert t.TX_PRELUDE not in pool.conn.sql()


def test_claim_returns_none_when_nothing_is_due() -> None:
    assert JobClient(FakePool()).claim(["test.echo"]) is None


def test_a_claimed_job_opens_transactions_with_its_correlation_id() -> None:
    ctx = CLAIMED.context()
    assert (ctx.tenant_id, ctx.request_id) == (TENANT, "req-7")


@pytest.mark.parametrize(
    ("method", "sql", "args"),
    [
        ("extend", j.EXTEND, (JOB, TOKEN)),
        ("fail", j.FAIL, (JOB, TOKEN, "boom", False)),
        ("release", j.RELEASE, (JOB, TOKEN)),
    ],
)
def test_bookkeeping_commits_in_its_own_tenant_transaction_without_an_audit_row(
    method: str, sql: str, args: tuple[Any, ...]
) -> None:
    conn = FakeConnection(
        wrote=True,
        heads=[3, 3],
        responder=lambda s, p: [{"lease_until": UNTIL}] if s == j.EXTEND else None,
    )
    client = JobClient(FakePool(conn))
    if method == "fail":
        client.fail(CLAIMED, "boom", permanent=False)
    else:
        getattr(client, method)(CLAIMED)
    assert conn.sql() == [t.TX_PRELUDE, t.TX_CONTEXT, t.HEAD_SEQ, sql, t.WROTE, "COMMIT"]
    assert conn.statements[1].params == (TENANT, "req-7", "", "system", "")
    assert conn.statements[3].params == args
    assert t.APPEND not in conn.sql()


def test_extend_returns_the_new_lease_end() -> None:
    conn = FakeConnection(
        responder=lambda s, p: [{"lease_until": UNTIL}] if s == j.EXTEND else None
    )
    assert JobClient(FakePool(conn)).extend(CLAIMED) == UNTIL


def test_fail_cuts_the_error_to_2000_characters() -> None:
    conn = FakeConnection()
    JobClient(FakePool(conn)).fail(CLAIMED, "e" * 5000, permanent=True)
    params = next(s.params for s in conn.statements if s.sql == j.FAIL)
    assert params is not None
    assert len(params[2]) == 2000 and params[3] is True


@pytest.mark.parametrize("sql", [j.EXTEND, j.PAYLOAD, j.COMPLETE])
def test_a_stale_lease_is_raised_as_stale_lease(sql: str) -> None:
    conn = FakeConnection(fail_on=sql, fail_with=STALE)
    pool = FakePool(conn)
    client = JobClient(pool)
    with pytest.raises(StaleLease):
        if sql == j.EXTEND:
            client.extend(CLAIMED)
        elif sql == j.PAYLOAD:
            TenantDb(pool).tx(CLAIMED.context(), lambda q: client.payload(q, CLAIMED))
        else:
            TenantDb(pool).tx(CLAIMED.context(), lambda q: client.complete(q, CLAIMED))
    assert conn.sql()[-1] == "ROLLBACK"


def test_other_database_errors_are_not_turned_into_stale_lease() -> None:
    conn = FakeConnection(
        fail_on=j.EXTEND, fail_with=FakePgError("P0001", "humanagi:tenant-context")
    )
    with pytest.raises(FakePgError):
        JobClient(FakePool(conn)).extend(CLAIMED)


def test_complete_is_the_first_statement_of_a_result_transaction() -> None:
    conn = FakeConnection(wrote=True)
    pool = FakePool(conn)
    client = JobClient(pool)

    def result(q: t.TenantQuery) -> None:
        client.complete(q, CLAIMED)
        q.query("INSERT INTO x VALUES (%s)", (1,))

    TenantDb(pool).tx(CLAIMED.context(), result, audit_exempt="test queue")
    assert conn.sql()[3] == j.COMPLETE
    assert conn.statements[3].params == (JOB, TOKEN)


def test_payload_returns_the_job_data() -> None:
    conn = FakeConnection(responder=lambda s, p: [{"data": {"a": 1}}] if s == j.PAYLOAD else None)
    pool = FakePool(conn)
    data = TenantDb(pool).tx(
        CLAIMED.context(), lambda q: JobClient(pool).payload(q, CLAIMED), read_only=True
    )
    assert data == {"a": 1}


def test_state_reads_the_job_state() -> None:
    row = {"out_state": "dead", "out_dead_reason": "failed", "out_attempts": 4}
    conn = FakeConnection(responder=lambda s, p: [row] if s == j.STATE else None)
    pool = FakePool(conn)
    state = TenantDb(pool).tx(CLAIMED.context(), lambda q: JobClient(pool).state(q, JOB))
    assert state == j.JobState("dead", "failed", 4)


def test_cleanup_returns_the_function_summary() -> None:
    conn = FakeConnection(
        responder=lambda s, p: [{"summary": {"skipped": True}}] if s == j.CLEANUP else None
    )
    assert JobClient(FakePool(conn)).cleanup() == {"skipped": True}


def test_stats_drops_the_out_prefix() -> None:
    row = {"out_queue": "test.echo", "out_queued": 2, "out_oldest_due_s": 1.5}
    conn = FakeConnection(responder=lambda s, p: [row] if s == j.STATS else None)
    assert job_stats(conn) == [{"queue": "test.echo", "queued": 2, "oldest_due_s": 1.5}]  # type: ignore[arg-type]
