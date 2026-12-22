"""The contract between humanagi_db and @humanagi/db (F-20a item 34, ADR-0051).

Reads the TypeScript sources and checks that the Python twin sends the same
statements, refuses the same transaction control, and knows the same queue
names and audit stages. No database.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from humanagi_db import QUEUE_NAMES, audit, tenant

ROOT = Path(__file__).resolve().parents[4]
CORE_TS = ROOT / "packages/db/src/core.ts"
AUDITED_TX_TS = ROOT / "packages/db/src/audited-tx.ts"
CORE_TEST_TS = ROOT / "packages/db/src/core.test.ts"
ACTIONS_TS = ROOT / "packages/db/src/audit/actions.ts"
QUEUES_JSON = ROOT / "packages/shared/src/jobs/queues.json"


def normalise(sql: str) -> str:
    return " ".join(re.sub(r"\$\d+", "%s", sql).split())


def ts_string_const(source: str, name: str) -> str:
    match = re.search(rf'const {name} =\s*"((?:[^"\\]|\\.)*)";', source)
    assert match is not None, f"{name} not found"
    value: str = json.loads(f'"{match.group(1)}"')
    return value


def ts_array(source: str, start: str) -> list[str]:
    """The quoted strings of the array literal that follows `start`, comments removed."""
    i = source.index(start)
    body = source[source.index("[", i) : source.index("]", i)]
    body = re.sub(r"//[^\n]*", "", body)
    return re.findall(r'"([^"]*)"', body)


def test_the_context_and_append_statements_match_core_ts() -> None:
    core = CORE_TS.read_text()
    assert normalise(ts_string_const(core, "TX_CONTEXT")) == normalise(tenant.TX_CONTEXT)
    assert normalise(ts_string_const(core, "APPEND")) == normalise(tenant.APPEND)


def test_the_prelude_matches_core_ts() -> None:
    core = CORE_TS.read_text()
    match = re.search(r"return `(BEGIN; SET LOCAL ROLE )\$\{tenantRole\}`;", core)
    assert match is not None
    assert tenant.TX_PRELUDE == f"{match.group(1)}{tenant.WORKER_TENANT_ROLE}"


def test_the_write_check_matches_audited_tx_ts() -> None:
    assert normalise(tenant.WROTE) in normalise(AUDITED_TX_TS.read_text())


def test_transaction_control_matches_audited_tx_ts() -> None:
    names = ts_array(AUDITED_TX_TS.read_text(), "const TRANSACTION_CONTROL")
    assert names
    assert frozenset(names) == tenant.TRANSACTION_CONTROL


def first_keyword_cases() -> list[tuple[str, str]]:
    source = CORE_TEST_TS.read_text()
    block = source[source.index("it.each([") : source.index("])(")]
    pair = r'\[\s*("(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")\s*\]'
    cases = [(json.loads(a), json.loads(b)) for a, b in re.findall(pair, block)]
    assert len(cases) >= 5
    return cases


@pytest.mark.parametrize(("sql", "keyword"), first_keyword_cases())
def test_first_keyword_matches_core_test_ts(sql: str, keyword: str) -> None:
    assert tenant.first_keyword(sql) == keyword


def test_queue_names_match_queues_json() -> None:
    assert list(QUEUE_NAMES) == json.loads(QUEUES_JSON.read_text())


def test_audit_stages_match_actions_ts() -> None:
    source = ACTIONS_TS.read_text()
    assert tuple(ts_array(source, "export const STAGES")) == audit.STAGES
    assert tuple(ts_array(source, "export const OUTCOME_STAGES")) == audit.OUTCOME_STAGES
