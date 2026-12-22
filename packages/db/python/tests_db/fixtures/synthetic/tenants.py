# Synthetic test data (CLAUDE.md §5.2): tenants for the humanagi_db database tests; not real data.
"""Seeds tenants as humanagi_platform, the way provisioning opens them (F-05)."""

from __future__ import annotations

import uuid
from typing import Any

import psycopg


def seed_tenant(platform: psycopg.Connection[Any], name: str) -> str:
    """A tenant and its audit chain; returns the tenant ID."""
    row = platform.execute(
        "INSERT INTO app.tenants (name, keycloak_org_id) VALUES (%s, %s) RETURNING id::text",
        (f"{name} {uuid.uuid4().hex[:8]}", f"org-{uuid.uuid4()}"),
    ).fetchone()
    assert row is not None
    tenant_id: str = row[0]
    platform.execute(
        "SELECT app.audit_open_tenant_chain(%s, 'system', NULL, 'test:seed')", (tenant_id,)
    )
    return tenant_id
