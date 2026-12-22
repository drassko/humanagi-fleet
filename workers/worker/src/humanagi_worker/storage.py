"""The worker's object storage client (F-20a Technical Plan §10; rule 10).

A thin wrapper over minio-py that uses plain S3 calls only: get (streamed),
put, copy, stat and delete, all in one bucket. TLS 1.3 is the minimum, the
internal CA is the only trust anchor and host names are checked (ADR-0030).
The region is passed so the client never asks for the bucket's location,
which the worker's key is not allowed to do (ADR-0051).
"""

from __future__ import annotations

import ssl
from pathlib import Path
from typing import BinaryIO

import urllib3
from minio import Minio
from minio.commonconfig import CopySource
from minio.datatypes import Object

from humanagi_worker.config import Config

CONNECT_TIMEOUT_S = 5
READ_TIMEOUT_S = 60
RETRIES = 3


class KeyRefused(ValueError):  # noqa: N818
    """An object key outside the tenant prefix, or with a `..` part."""


def check_key(key: str) -> str:
    if not key.startswith("t/") or ".." in key.split("/") or "//" in key:
        raise KeyRefused("Object keys start with t/ and have no empty or '..' parts")
    return key


def tls_context(ca_file: Path) -> ssl.SSLContext:
    """TLS 1.3 at least, trusting only the internal CA, with host-name checking."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_verify_locations(cafile=str(ca_file))
    return context


def http_client(ca_file: Path) -> urllib3.PoolManager:
    return urllib3.PoolManager(
        ssl_context=tls_context(ca_file),
        timeout=urllib3.Timeout(connect=CONNECT_TIMEOUT_S, read=READ_TIMEOUT_S),
        retries=urllib3.Retry(total=RETRIES, backoff_factor=0.5),
    )


class ObjectStore:
    """Objects in the install's bucket, reached with the worker's own key."""

    def __init__(self, client: Minio, bucket: str) -> None:
        self._client = client
        self._bucket = bucket

    @classmethod
    def from_config(cls, config: Config) -> ObjectStore:
        client = Minio(
            config.s3_host_port,
            access_key=config.s3_access_key,
            secret_key=config.s3_secret_key,
            secure=True,
            region=config.s3_region,
            http_client=http_client(config.ca_file),
        )
        return cls(client, config.s3_bucket)

    def get_stream(self, key: str) -> urllib3.BaseHTTPResponse:
        """The object's body as a stream; the caller closes it and calls `release_conn()`."""
        key = check_key(key)
        return self._client.get_object(self._bucket, key)

    def put(
        self,
        key: str,
        stream: BinaryIO,
        size: int,
        content_type: str = "application/octet-stream",
    ) -> None:
        key = check_key(key)
        self._client.put_object(self._bucket, key, stream, size, content_type)

    def copy(self, src: str, dst: str) -> None:
        src, dst = check_key(src), check_key(dst)
        self._client.copy_object(self._bucket, dst, CopySource(self._bucket, src))

    def stat(self, key: str) -> Object:
        key = check_key(key)
        return self._client.stat_object(self._bucket, key)

    def delete(self, key: str) -> None:
        key = check_key(key)
        self._client.remove_object(self._bucket, key)
