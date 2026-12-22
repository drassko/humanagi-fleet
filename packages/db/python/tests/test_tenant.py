"""TenantDb.tx with a fake connection (F-20a item 35): context, order, guard, audit check."""

from __future__ import annotations

import json

import pytest
from fakes import FakeConnection, FakePgError, FakePool

from humanagi_db import (
    ActionSpec,
    AuditEntry,
    AuditEntryInvalid,
    AuditMissing,
    AuditWriteFailed,
    CommitOutcomeUnknown,
    ReadOnlyViolated,
    TenantContext,
    TenantContextMissing,
    TenantDb,
    TenantQuery,
    TransactionControlRefused,
)
from humanagi_db import tenant as t

TENANT = "11111111-1111-4111-8111-111111111111"
TARGET = "22222222-2222-4222-8222-222222222222"
CTX = TenantContext(TENANT, "req-1")
ACTIONS = {
    "maps.import.requested": ActionSpec("map_import", ("requested", "succeeded", "failed")),
}


def run(conn: FakeConnection, fn, **kwargs):  # type: ignore[no-untyped-def]
    pool = FakePool(conn)
    try:
        return TenantDb(pool).tx(CTX, fn, **kwargs)
    finally:
        assert pool.out == 0


# The context ------------------------------------------------------------------


@pytest.mark.parametrize("tenant_id", ["", "not-a-uuid", "11111111-1111-4111-8111-11111111111"])
def test_a_tenant_that_is_not_a_uuid_is_refused(tenant_id: str) -> None:
    with pytest.raises(TenantContextMissing):
        TenantContext(tenant_id, "req-1")


@pytest.mark.parametrize("request_id", ["", "x" * 129])
def test_a_request_id_outside_1_to_128_characters_is_refused(request_id: str) -> None:
    with pytest.raises(TenantContextMissing):
        TenantContext(TENANT, request_id)


def test_a_request_id_of_128_characters_is_accepted() -> None:
    assert TenantContext(TENANT, "x" * 128).request_id == "x" * 128


def test_tx_without_a_context_opens_nothing() -> None:
    conn = FakeConnection()
    with pytest.raises(TenantContextMissing):
        TenantDb(FakePool(conn)).tx(None, lambda q: None)  # type: ignore[arg-type]
    assert conn.statements == []


# The order of statements --------------------------------------------------------


def test_a_read_runs_prelude_context_head_fn_check_commit_in_order() -> None:
    conn = FakeConnection()
    run(conn, lambda q: q.query("SELECT 1 AS one"))
    assert conn.sql() == [
        t.TX_PRELUDE,
        t.TX_CONTEXT,
        t.HEAD_SEQ,
        "SELECT 1 AS one",
        t.WROTE,
        "COMMIT",
    ]
    assert conn.statements[1].params == (TENANT, "req-1", "", "system", "")
    # The prelude has two statements and no parameters; everything else has a tuple.
    assert conn.statements[0].params is None
    assert conn.statements[3].params == ()


def test_a_statement_without_parameters_is_prepared() -> None:
    conn = FakeConnection()
    run(conn, lambda q: q.query("SELECT 1"))
    assert conn.statements[3].prepare is True


def test_a_statement_with_parameters_uses_the_extended_protocol_unprepared() -> None:
    conn = FakeConnection()
    run(conn, lambda q: q.query("SELECT %s", (1,)))
    assert conn.statements[3].params == (1,)
    assert conn.statements[3].prepare is None


def test_queued_audit_rows_are_appended_last_then_commit() -> None:
    conn = FakeConnection(wrote=True)

    def fn(q: TenantQuery) -> None:
        q.audit(
            AuditEntry(
                "maps.import.requested",
                "map_import",
                TARGET,
                stage="requested",
                details={"job_id": TARGET},
            )
        )
        q.query("UPDATE x SET y = 1")

    run(conn, fn, actions=ACTIONS)
    assert conn.sql()[-4:] == ["UPDATE x SET y = 1", t.WROTE, t.APPEND, "COMMIT"]
    append = conn.statements[-2].params
    assert append is not None
    assert append[:6] == ("maps.import.requested", "requested", None, "map_import", TARGET, None)
    assert json.loads(append[6]) == {"job_id": TARGET}


def test_an_error_in_fn_rolls_back_and_returns_the_connection() -> None:
    conn = FakeConnection()

    def fn(q: TenantQuery) -> None:
        raise KeyError("boom")

    with pytest.raises(KeyError):
        run(conn, fn)
    assert conn.sql()[-1] == "ROLLBACK"
    assert "COMMIT" not in conn.sql()
    assert not conn.closed


def test_a_failed_rollback_closes_the_connection() -> None:
    conn = FakeConnection(fail_on="ROLLBACK")

    def fn(q: TenantQuery) -> None:
        raise KeyError("boom")

    with pytest.raises(KeyError):
        run(conn, fn)
    assert conn.closed


def test_a_lost_connection_during_commit_leaves_the_outcome_unknown() -> None:
    conn = FakeConnection(fail_on="COMMIT", fail_with=__import__("psycopg").OperationalError("x"))
    with pytest.raises(CommitOutcomeUnknown):
        run(conn, lambda q: None)
    assert conn.closed
    assert "ROLLBACK" not in conn.sql()


def test_the_query_object_is_unusable_after_the_transaction() -> None:
    conn = FakeConnection()
    kept: list[TenantQuery] = []
    run(conn, kept.append)
    with pytest.raises(RuntimeError):
        kept[0].query("SELECT 1")


# The statement guard ------------------------------------------------------------


@pytest.mark.parametrize(
    "sql",
    [
        "COMMIT",
        "  rollback",
        "/* c */ SAVEPOINT s",
        "-- x\nRELEASE s",
        "BEGIN",
        "START TRANSACTION",
        "END",
        "ABORT",
        "PREPARE TRANSACTION 'x'",
        "SELECT 1; COMMIT",
        "SELECT 1; SET ROLE x",
        "SELECT 1;",
        "SELECT 'a'; SELECT 2",
        "SELECT 'unterminated",
        "SELECT /* unterminated",
        "SELECT $$unterminated",
        'SELECT "unterminated',
    ],
)
def test_query_refuses_transaction_control_and_a_second_statement(sql: str) -> None:
    conn = FakeConnection()
    with pytest.raises(TransactionControlRefused):
        run(conn, lambda q: q.query(sql))
    assert sql not in conn.sql()
    assert conn.sql()[-1] == "ROLLBACK"


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT ';'",
        "SELECT 'it''s; fine'",
        "SELECT E'a\\'; b'",
        'SELECT 1 AS "a;b"',
        "SELECT 1 -- ; comment",
        "SELECT /* ; /* nested ; */ */ 1",
        "SELECT $$ ; $$",
        "SELECT $tag$ ; $tag$",
        "SELECT x$1 FROM t",
        "SELECT 1 /* COMMIT */",
    ],
)
def test_a_semicolon_inside_literals_names_and_comments_is_allowed(sql: str) -> None:
    assert not t.has_statement_separator(sql)


# The audit check --------------------------------------------------------------------


def test_a_write_without_an_audit_row_raises_and_rolls_back() -> None:
    conn = FakeConnection(wrote=True, heads=[5, 5])
    with pytest.raises(AuditMissing):
        run(conn, lambda q: q.query("UPDATE x SET y = 1"))
    assert conn.sql().count(t.HEAD_SEQ) == 2
    assert conn.sql()[-1] == "ROLLBACK"


def test_a_write_passes_when_the_audit_head_rose_inside_the_transaction() -> None:
    conn = FakeConnection(wrote=True, heads=[5, 6])
    run(conn, lambda q: q.query("SELECT app.map_import_commit(%s)", (TARGET,)))
    assert conn.sql().count(t.HEAD_SEQ) == 2
    assert conn.sql()[-1] == "COMMIT"


def test_an_exempt_write_passes_without_reading_the_head_again() -> None:
    conn = FakeConnection(wrote=True)
    run(conn, lambda q: q.query("UPDATE x SET y = 1"), audit_exempt="job bookkeeping")
    assert conn.sql().count(t.HEAD_SEQ) == 1
    assert conn.sql()[-1] == "COMMIT"


def test_an_empty_exemption_is_refused() -> None:
    with pytest.raises(ValueError, match="reason"):
        run(FakeConnection(), lambda q: None, audit_exempt="  ")


def test_a_read_only_transaction_that_wrote_raises() -> None:
    conn = FakeConnection(wrote=True)
    with pytest.raises(ReadOnlyViolated):
        run(
            conn,
            lambda q: q.query("SELECT app.job_payload(%s, %s)", (TARGET, TARGET)),
            read_only=True,
        )
    assert conn.sql()[-1] == "ROLLBACK"


def test_a_read_only_transaction_cannot_queue_an_audit_row() -> None:
    with pytest.raises(ReadOnlyViolated):
        run(
            FakeConnection(),
            lambda q: q.audit(AuditEntry("maps.import.requested", "map_import", stage="requested")),
            read_only=True,
            actions=ACTIONS,
        )


def test_a_failed_append_is_reported_as_audit_write_failed() -> None:
    conn = FakeConnection(wrote=True, fail_on=t.APPEND, fail_with=FakePgError("23514"))
    with pytest.raises(AuditWriteFailed):
        run(
            conn,
            lambda q: q.audit(AuditEntry("maps.import.requested", "map_import", stage="requested")),
            actions=ACTIONS,
        )


# Audit entries ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "entry",
    [
        AuditEntry("maps.cloud.exported", "map_version"),  # not declared
        AuditEntry("maps.import.requested", "map_import", stage="done"),  # stage not allowed
        AuditEntry("maps.import.requested", "map_version", stage="requested"),  # kind
        AuditEntry("maps.import.requested", "map_import", "nope", stage="requested"),
        AuditEntry("maps.import.requested", "map_import", stage="succeeded"),  # no correlates
        AuditEntry("maps.import.requested", "map_import", stage="requested", correlates_seq=3),
        AuditEntry("maps.import.requested", "map_import", stage="requested", reason="r" * 501),
        AuditEntry(
            "maps.import.requested", "map_import", stage="requested", details={"x": "y" * 1900}
        ),
        AuditEntry("maps.import.requested", "map_import", stage="requested", details={"x": {1, 2}}),
    ],
)
def test_invalid_audit_entries_are_refused(entry: AuditEntry) -> None:
    with pytest.raises(AuditEntryInvalid):
        run(FakeConnection(), lambda q: q.audit(entry), actions=ACTIONS)


def test_an_outcome_with_its_requested_row_is_accepted() -> None:
    conn = FakeConnection(wrote=True)
    entry = AuditEntry(
        "maps.import.requested", "map_import", TARGET, stage="succeeded", correlates_seq=7
    )
    run(conn, lambda q: q.audit(entry), actions=ACTIONS)
    append = conn.statements[-2].params
    assert append is not None and append[2] == "7"


# enqueue ----------------------------------------------------------------------------------


def test_enqueue_maps_the_keywords_to_the_database_options() -> None:
    conn = FakeConnection(responder=lambda sql, p: [{"id": TARGET}] if sql == t.ENQUEUE else None)
    job_id = run(
        conn,
        lambda q: q.enqueue("test.echo", {"a": 1}, unique_key="k", expire_in_seconds=60),
        audit_exempt="test",
    )
    assert job_id == TARGET
    params = next(s.params for s in conn.statements if s.sql == t.ENQUEUE)
    assert params is not None
    assert params[0] == "test.echo"
    assert json.loads(params[1]) == {"a": 1}
    assert json.loads(params[2]) == {"uniqueKey": "k", "expireInSeconds": 60}


def test_enqueue_returns_none_for_a_duplicate() -> None:
    conn = FakeConnection(responder=lambda sql, p: [{"id": None}] if sql == t.ENQUEUE else None)
    assert run(conn, lambda q: q.enqueue("test.echo", {}, unique_key="k")) is None


@pytest.mark.parametrize(
    "kwargs",
    [
        {"unique_key": ""},
        {"unique_key": "k" * 201},
        {"expire_in_seconds": 59},
        {"expire_in_seconds": 604_801},
        {"expire_in_seconds": 60.5},
        {"expire_in_seconds": True},
    ],
)
def test_enqueue_refuses_options_out_of_range(kwargs: dict[str, object]) -> None:
    conn = FakeConnection()
    with pytest.raises(ValueError):
        run(conn, lambda q: q.enqueue("test.echo", {}, **kwargs))  # type: ignore[arg-type]
    assert t.ENQUEUE not in conn.sql()


def test_enqueue_refuses_a_payload_over_64_kib() -> None:
    with pytest.raises(ValueError, match="65536"):
        run(FakeConnection(), lambda q: q.enqueue("test.echo", {"x": "y" * 65_536}))
