import io
import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime

from humanagi_db import ClaimedJob

from humanagi_worker.logging import bind_job, bind_loop, correlation_id, create_logger, event

# Synthetic IDs (CLAUDE.md §5.2): not real data.
JOB = ClaimedJob(
    "33333333-3333-4333-8333-333333333333",
    "11111111-1111-4111-8111-111111111111",
    "test.echo",
    2,
    "44444444-4444-4444-8444-444444444444",
    datetime(2026, 12, 22, tzinfo=UTC),
    "c-1",
)


def _lines(stream: io.StringIO) -> list[dict[str, object]]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def test_json_shape() -> None:
    stream = io.StringIO()
    create_logger("worker", stream).info("hello", extra={"tenant_id": "t1"})
    line = _lines(stream)[0]
    assert line["service"] == "worker"
    assert line["level"] == "info"
    assert line["message"] == "hello"
    assert line["tenant_id"] == "t1"


def test_redacts_secrets_at_any_depth() -> None:
    stream = io.StringIO()
    fields = {"password": "p1", "body": {"token": "t1", "inner": [{"secret": "s1"}]}}
    create_logger("worker", stream).info("x", extra={"fields": fields})
    text = stream.getvalue()
    for value in ("p1", "t1", "s1"):
        assert value not in text
    assert "[redacted]" in text


def test_correlation_id_from_the_claim() -> None:
    stream = io.StringIO()
    log = bind_job(create_logger("worker", stream), JOB)
    log.info("job started", extra={"fields": {"capture_id": "cap-1"}, "correlation_id": "other"})
    line = _lines(stream)[0]
    assert line["correlation_id"] == "c-1"
    assert line["tenant_id"] == JOB.tenant_id
    assert line["capture_id"] == "cap-1"


def test_correlation_id_created_when_missing() -> None:
    assert correlation_id("abc") == "abc"
    assert len(correlation_id(None)) == 36


def test_redacts_mixed_case_and_compound_keys() -> None:
    stream = io.StringIO()
    fields = {
        "headers": {"Authorization": "Bearer x", "X-Api-Key": "k1"},
        "job": {"payload": {"creds": {"Password": "p3"}}},
        "items": [{"access_token": "a1"}, ({"client_secret": "cs1"},)],
        "count": 3,
    }
    create_logger("worker", stream).info("x", extra={"fields": fields})
    text = stream.getvalue()
    for value in ("Bearer x", "k1", "p3", "a1", "cs1"):
        assert value not in text
    assert _lines(stream)[0]["count"] == 3


def test_exception_traceback_is_logged() -> None:
    stream = io.StringIO()
    log = create_logger("worker", stream)
    try:
        raise ValueError("boom")
    except ValueError:
        log.exception("job failed")
    line = _lines(stream)[0]
    assert "ValueError: boom" in str(line["exception"])
    assert "Traceback" in str(line["exception"])


def test_fields_cannot_overwrite_reserved_keys() -> None:
    stream = io.StringIO()
    log = bind_job(create_logger("worker", stream), JOB)
    log.info("x", extra={"fields": {"correlation_id": "evil", "service": "other", "level": "x"}})
    line = _lines(stream)[0]
    assert line["correlation_id"] == "c-1"
    assert line["service"] == "worker"
    assert line["level"] == "info"
    assert line["field_correlation_id"] == "evil"


@dataclass
class Creds:
    user: str
    password: str


class HttpError(Exception):
    def __init__(self, message: str, headers: dict[str, str]) -> None:
        super().__init__(message)
        self.headers = headers


def test_redacts_dataclasses_and_objects() -> None:
    stream = io.StringIO()
    fields = {
        "creds": Creds("u1", "dp1"),
        "error": HttpError("request failed", {"Authorization": "Bearer h1"}),
    }
    create_logger("worker", stream).info("x", extra={"fields": fields})
    text = stream.getvalue()
    for value in ("dp1", "Bearer h1"):
        assert value not in text
    line = _lines(stream)[0]
    assert line["creds"] == {"user": "u1", "password": "[redacted]"}
    assert line["error"] == {
        "type": "HttpError",
        "message": "request failed",
        "headers": {"Authorization": "[redacted]"},
    }


# F-20a: the job and loop context, event lines, levels -------------------------


def test_a_bound_job_carries_its_id_queue_attempt_and_tenant() -> None:
    stream = io.StringIO()
    event(bind_job(create_logger("worker", stream), JOB), "claimed")
    line = _lines(stream)[0]
    assert line["event"] == "claimed" and line["message"] == "claimed"
    assert line["job_id"] == JOB.job_id
    assert line["queue"] == "test.echo"
    assert line["attempt"] == 2
    assert line["tenant_id"] == JOB.tenant_id
    # The lease token is never written.
    assert JOB.lease_token not in stream.getvalue()


def test_the_dead_line_is_at_error_level_with_its_reason() -> None:
    stream = io.StringIO()
    log = bind_job(create_logger("worker", stream), JOB)
    event(log, "dead", logging.ERROR, dead_reason="failed", last_error="boom", duration_ms=5)
    line = _lines(stream)[0]
    assert line["level"] == "error"
    assert (line["event"], line["dead_reason"], line["last_error"]) == ("dead", "failed", "boom")


def test_context_fields_of_an_unbound_event_are_written_as_context_keys() -> None:
    stream = io.StringIO()
    event(create_logger("worker", stream), "dead", job_id="j1", queue="test.echo")
    line = _lines(stream)[0]
    assert line["job_id"] == "j1" and line["queue"] == "test.echo"
    assert "field_job_id" not in line


def test_the_queue_stats_line_has_its_fields() -> None:
    stream = io.StringIO()
    event(
        create_logger("worker", stream),
        "queue_stats",
        queue="test.echo",
        queued=1,
        active=0,
        dead_total=2,
        completed_60s=3,
        dead_60s=0,
        oldest_due_s=1.5,
    )
    line = _lines(stream)[0]
    assert {k: line[k] for k in ("event", "queue", "queued", "dead_total", "oldest_due_s")} == {
        "event": "queue_stats",
        "queue": "test.echo",
        "queued": 1,
        "dead_total": 2,
        "oldest_due_s": 1.5,
    }


def test_a_loop_logger_carries_the_loop_name() -> None:
    stream = io.StringIO()
    event(bind_loop(create_logger("worker", stream), "jobs.cleanup"), "loop_tick", outcome="ran")
    assert _lines(stream)[0]["loop"] == "jobs.cleanup"


def test_the_level_is_applied() -> None:
    stream = io.StringIO()
    log = create_logger("worker", stream, level="warning")
    log.info("hidden")
    log.warning("shown")
    assert [line["message"] for line in _lines(stream)] == ["shown"]


def test_bind_job_takes_no_payload() -> None:
    # The payload never reaches a log line: bind_job takes the claim only.
    import inspect

    assert list(inspect.signature(bind_job).parameters) == ["logger", "job"]
