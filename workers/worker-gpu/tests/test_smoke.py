import io
import json
from dataclasses import dataclass

from humanagi_worker_gpu.logging import bind_job, correlation_id, create_logger


def _lines(stream: io.StringIO) -> list[dict[str, object]]:
    return [json.loads(line) for line in stream.getvalue().splitlines()]


def test_json_shape() -> None:
    stream = io.StringIO()
    create_logger("worker-gpu", stream).info("hello", extra={"tenant_id": "t1"})
    line = _lines(stream)[0]
    assert line["service"] == "worker-gpu"
    assert line["level"] == "info"
    assert line["message"] == "hello"
    assert line["tenant_id"] == "t1"


def test_redacts_secrets_at_any_depth() -> None:
    stream = io.StringIO()
    fields = {"password": "p1", "body": {"token": "t1", "inner": [{"secret": "s1"}]}}
    create_logger("worker-gpu", stream).info("x", extra={"fields": fields})
    text = stream.getvalue()
    for value in ("p1", "t1", "s1"):
        assert value not in text
    assert "[redacted]" in text


def test_correlation_id_from_job_payload() -> None:
    stream = io.StringIO()
    log = bind_job(
        create_logger("worker-gpu", stream), {"correlation_id": "c-1", "tenant_id": "t1"}
    )
    log.info("job started", extra={"fields": {"capture_id": "cap-1"}, "correlation_id": "other"})
    line = _lines(stream)[0]
    assert line["correlation_id"] == "c-1"
    assert line["tenant_id"] == "t1"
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
    create_logger("worker-gpu", stream).info("x", extra={"fields": fields})
    text = stream.getvalue()
    for value in ("Bearer x", "k1", "p3", "a1", "cs1"):
        assert value not in text
    assert _lines(stream)[0]["count"] == 3


def test_exception_traceback_is_logged() -> None:
    stream = io.StringIO()
    log = create_logger("worker-gpu", stream)
    try:
        raise ValueError("boom")
    except ValueError:
        log.exception("job failed")
    line = _lines(stream)[0]
    assert "ValueError: boom" in str(line["exception"])
    assert "Traceback" in str(line["exception"])


def test_fields_cannot_overwrite_reserved_keys() -> None:
    stream = io.StringIO()
    log = bind_job(create_logger("worker-gpu", stream), {"correlation_id": "c-1"})
    log.info("x", extra={"fields": {"correlation_id": "evil", "service": "other", "level": "x"}})
    line = _lines(stream)[0]
    assert line["correlation_id"] == "c-1"
    assert line["service"] == "worker-gpu"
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
    create_logger("worker-gpu", stream).info("x", extra={"fields": fields})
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
