"""Audit entries queued from Python, and their checks (F-20a, ADR-0051).

The same checks as `checkEntry` in `packages/db/src/audit/entry.ts`, except the
shape of `details`, which TypeScript checks with TypeBox and Python does not
(ADR-0051 records this limit). Python has no copy of the action list: a
transaction is given the actions it may write (`ActionSpec`), and the worker's
contract test checks every declared action against the generated
`packages/db/src/audit/actions.json`.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from humanagi_db.errors import AuditEntryInvalid

STAGES = (
    "done",
    "requested",
    "succeeded",
    "failed",
    "accepted",
    "rejected",
    "completed",
    "expired",
)
"""Every stage an audit row may have (`STAGES` in actions.ts)."""

OUTCOME_STAGES = ("succeeded", "failed", "accepted", "rejected", "completed", "expired")
"""The stages that close a `requested` row and carry its sequence number."""

DETAILS_MAX_BYTES = 1_900
REASON_MAX_CHARS = 500

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and _UUID.match(value) is not None


@dataclass(frozen=True)
class ActionSpec:
    """An audit action's target kind and allowed stages, as in actions.json."""

    target_kind: str
    stages: tuple[str, ...] = ("done",)


@dataclass(frozen=True)
class AuditEntry:
    """An audit row to append when the transaction commits."""

    action: str
    target_kind: str
    target_id: str | None = None
    stage: str = "done"
    correlates_seq: int | None = None
    reason: str | None = None
    details: Mapping[str, Any] = field(default_factory=dict)


def details_json(details: Mapping[str, Any]) -> str:
    """The details as JSON.stringify would write them (no spaces), for the size check."""
    return json.dumps(details, separators=(",", ":"), ensure_ascii=False)


def check_entry(entry: AuditEntry, actions: Mapping[str, ActionSpec]) -> AuditEntry:
    """Checks `entry` against the actions this transaction may write; returns it unchanged."""
    spec = actions.get(entry.action)
    if spec is None:
        raise AuditEntryInvalid(f"Audit action {entry.action} is not declared for this transaction")
    if entry.stage not in STAGES or entry.stage not in spec.stages:
        raise AuditEntryInvalid(f"Stage {entry.stage} is not allowed for {entry.action}")
    if entry.target_kind != spec.target_kind:
        raise AuditEntryInvalid(
            f"Target kind {entry.target_kind} is not {spec.target_kind} for {entry.action}"
        )
    if entry.target_id is not None and not is_uuid(entry.target_id):
        raise AuditEntryInvalid("Target ID is not a UUID")
    try:
        size = len(details_json(entry.details).encode("utf-8"))
    except (TypeError, ValueError) as err:
        raise AuditEntryInvalid("Details are not JSON") from err
    if size > DETAILS_MAX_BYTES:
        raise AuditEntryInvalid(f"Details are longer than {DETAILS_MAX_BYTES} bytes")
    if entry.reason is not None and len(entry.reason) > REASON_MAX_CHARS:
        raise AuditEntryInvalid(f"Reason is longer than {REASON_MAX_CHARS} characters")
    needs_request = entry.stage in OUTCOME_STAGES
    if needs_request != (entry.correlates_seq is not None):
        raise AuditEntryInvalid(
            f"An outcome ({entry.stage}) needs the requested row's sequence number"
            if needs_request
            else "Only an outcome may name a requested row"
        )
    return entry
