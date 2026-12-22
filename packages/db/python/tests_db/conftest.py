"""Database tests for humanagi_db (F-20a item 37), run in the stack by `worker-pytest`.

They connect as the superuser (setup and checks only), as humanagi_platform
(seeding tenants) and as humanagi_worker (everything under test), with TLS
1.3 against the internal CA.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from typing import Any

import psycopg
import pytest
from psycopg_pool import ConnectionPool

from humanagi_db import connect_pool
from tests_db.fixtures.synthetic.tenants import seed_tenant

# The harness table the test queues write to (RV6). No migration creates it;
# test runs do, as the superuser, so no install ever has it.
HARNESS_TABLE = """
CREATE TABLE IF NOT EXISTS app.zz_test_job_results (
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  echoed jsonb,
  written_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, job_id)
);
-- Everything in app belongs to humanagi_owner (the catalog test checks it).
ALTER TABLE app.zz_test_job_results OWNER TO humanagi_owner;
ALTER TABLE app.zz_test_job_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.zz_test_job_results FORCE ROW LEVEL SECURITY;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'app' AND tablename = 'zz_test_job_results') THEN
    CREATE POLICY tenant_isolation ON app.zz_test_job_results FOR ALL TO humanagi_worker_rw
      USING (tenant_id = (SELECT app.current_tenant()))
      WITH CHECK (tenant_id = (SELECT app.current_tenant()));
  END IF;
END $$;
GRANT INSERT, SELECT ON app.zz_test_job_results TO humanagi_worker_rw;
"""


def _env(name: str) -> str:
    value = os.environ.get(name, "")
    if value == "":
        pytest.exit(f"{name} is required for the database tests", returncode=2)
    return value


def _connect(user: str, password_var: str) -> psycopg.Connection[Any]:
    return psycopg.connect(
        host=os.environ.get("DB_HOST", "postgres"),
        port=int(os.environ.get("DB_PORT", "5432")),
        dbname=_env("DB_NAME"),
        user=user,
        password=_env(password_var),
        sslmode="verify-full",
        sslrootcert=_env("CA_FILE"),
        ssl_min_protocol_version="TLSv1.3",
        autocommit=True,
    )


@pytest.fixture(scope="session")
def superuser() -> Iterator[psycopg.Connection[Any]]:
    with _connect("postgres", "TEST_SUPERUSER_PASSWORD") as conn:
        conn.execute(HARNESS_TABLE)
        yield conn


@pytest.fixture(scope="session")
def tenants(superuser: psycopg.Connection[Any]) -> dict[str, str]:
    with _connect("humanagi_platform", "PLATFORM_DB_PASSWORD") as platform:
        return {"A": seed_tenant(platform, "py-db A"), "B": seed_tenant(platform, "py-db B")}


@pytest.fixture(scope="session")
def pool(superuser: psycopg.Connection[Any]) -> Iterator[ConnectionPool[Any]]:
    p = connect_pool(
        host=os.environ.get("DB_HOST", "postgres"),
        port=int(os.environ.get("DB_PORT", "5432")),
        dbname=_env("DB_NAME"),
        user="humanagi_worker",
        password=_env("WORKER_DB_PASSWORD"),
        ca_file=_env("CA_FILE"),
        size=2,
        application_name="humanagi-db-tests",
    )
    try:
        yield p
    finally:
        p.close()


@pytest.fixture
def queue() -> str:
    """A queue of this test's own, so claims never see another test's jobs."""
    return f"dbtest.p{uuid.uuid4().hex[:12]}"
