"""The connection pool (F-20a, ADR-0051; TLS as ADR-0030 requires).

Connections use autocommit, so psycopg never opens a transaction of its own:
`TenantDb.tx` sends BEGIN itself, as @humanagi/db does. The password is passed
as a keyword, never inside a connection string that could be logged.
"""

from __future__ import annotations

from psycopg import Connection
from psycopg_pool import ConnectionPool


def connect_pool(
    *,
    host: str,
    port: int,
    dbname: str,
    user: str,
    password: str,
    ca_file: str,
    size: int,
    application_name: str,
) -> ConnectionPool[Connection[tuple[object, ...]]]:
    """Opens a pool of `size` connections: TLS 1.3, verify-full against the internal CA."""
    if size < 1:
        raise ValueError("size must be at least 1")
    return ConnectionPool(
        conninfo="",
        kwargs={
            "host": host,
            "port": port,
            "dbname": dbname,
            "user": user,
            "password": password,
            "sslmode": "verify-full",
            "sslrootcert": ca_file,
            "ssl_min_protocol_version": "TLSv1.3",
            "application_name": application_name,
            "autocommit": True,
        },
        min_size=size,
        max_size=size,
        name=application_name,
        # A connection lost while idle (a database restart) is found and
        # replaced at checkout, not handed to a job.
        check=ConnectionPool.check_connection,
        open=True,
    )
