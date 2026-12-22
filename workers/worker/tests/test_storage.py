"""The storage client (F-20a item 48): TLS, the endpoint, the region, timeouts, keys."""

from __future__ import annotations

import ssl
import subprocess
from pathlib import Path
from typing import Any

import pytest
import urllib3

from humanagi_worker import storage
from humanagi_worker.config import load

SECRETS = {"DB_PASSWORD": "x", "S3_ACCESS_KEY": "ak", "S3_SECRET_KEY": "sk"}


@pytest.fixture(scope="module")
def ca_file(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A throwaway self-signed CA certificate (synthetic; CLAUDE.md §5.2)."""
    folder = tmp_path_factory.mktemp("ca")
    cert = folder / "ca.pem"
    subprocess.run(  # noqa: S603
        [  # noqa: S607
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-nodes",
            "-keyout",
            str(folder / "ca.key"),
            "-out",
            str(cert),
            "-days",
            "1",
            "-subj",
            "/CN=test-ca",
        ],
        check=True,
        capture_output=True,
    )
    return cert


def test_the_tls_context_requires_tls_1_3_and_checks_host_names(ca_file: Path) -> None:
    context = storage.tls_context(ca_file)
    assert context.minimum_version == ssl.TLSVersion.TLSv1_3
    assert context.check_hostname
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert len(context.get_ca_certs()) == 1


def test_the_http_client_has_the_timeouts_and_retries(ca_file: Path) -> None:
    pool = storage.http_client(ca_file)
    timeout = pool.connection_pool_kw["timeout"]
    assert (timeout.connect_timeout, timeout.read_timeout) == (5, 60)
    assert pool.connection_pool_kw["retries"].total == 3
    assert pool.connection_pool_kw["ssl_context"].minimum_version == ssl.TLSVersion.TLSv1_3


def test_the_client_strips_the_scheme_and_passes_the_region(
    ca_file: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: dict[str, Any] = {}

    class FakeMinio:
        def __init__(self, endpoint: str, **kwargs: Any) -> None:
            seen["endpoint"] = endpoint
            seen.update(kwargs)

    monkeypatch.setattr(storage, "Minio", FakeMinio)
    config = load({**SECRETS, "TLS_DIR": str(ca_file.parent), "S3_REGION": "eu-1"})
    storage.ObjectStore.from_config(config)
    assert seen["endpoint"] == "objectstore:9000"
    assert seen["secure"] is True
    assert seen["region"] == "eu-1"
    assert isinstance(seen["http_client"], urllib3.PoolManager)


def test_with_a_region_no_location_call_is_made(ca_file: Path) -> None:
    """A stubbed http_client sees exactly one request, the object's, and no ?location."""
    requests: list[str] = []

    class Response:
        status = 200
        headers = urllib3.HTTPHeaderDict(
            {"Content-Length": "0", "ETag": '"e"', "Last-Modified": "Tue, 22 Dec 2026 00:00:00 GMT"}
        )
        data = b""

        def release_conn(self) -> None:
            return None

        def close(self) -> None:
            return None

    class Stub(urllib3.PoolManager):
        def urlopen(self, method: str, url: str, **kwargs: Any) -> Any:  # type: ignore[override]
            requests.append(f"{method} {url}")
            return Response()

    from minio import Minio

    client = Minio(
        "objectstore:9000", "ak", "sk", secure=True, region="us-east-1", http_client=Stub()
    )
    storage.ObjectStore(client, "humanagi").stat("t/a/sites/b/maps/c")
    assert len(requests) == 1
    assert "location" not in requests[0]
    assert requests[0].startswith("HEAD https://objectstore:9000/humanagi/t/a/sites/b/maps/c")


@pytest.mark.parametrize("key", ["robots/x", "/t/x", "t/../x", "t/a/../b", "t//x", "x/t/y"])
def test_keys_outside_the_tenant_prefix_are_refused(key: str) -> None:
    with pytest.raises(storage.KeyRefused):
        storage.check_key(key)


def test_a_tenant_key_is_accepted() -> None:
    assert storage.check_key("t/a/sites/b/maps/c.pcd") == "t/a/sites/b/maps/c.pcd"


def test_every_call_checks_its_key() -> None:
    store = storage.ObjectStore(object(), "humanagi")  # type: ignore[arg-type]
    for call in (
        lambda: store.get_stream("x"),
        lambda: store.stat("x"),
        lambda: store.delete("x"),
        lambda: store.copy("t/a", "x"),
        lambda: store.copy("x", "t/a"),
    ):
        with pytest.raises(storage.KeyRefused):
            call()
