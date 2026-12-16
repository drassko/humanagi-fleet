"""Tests for check_doc_drift.py: clean on the real docs, failing on edited copies."""

import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import check_doc_drift as drift  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
FILES = [
    drift.CLAUDE,
    drift.DESIGN,
    drift.ADR_INDEX,
    drift.TOKENS_CSS,
    drift.TOKENS_JSON,
    drift.ALLOWLIST,
    drift.TOKENS_COPY,
]


@pytest.fixture()
def copy(tmp_path: Path) -> Path:
    for f in FILES:
        (tmp_path / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / f, tmp_path / f)
    return tmp_path


def edit(root: Path, rel: str, old: str, new: str) -> None:
    path = root / rel
    text = path.read_text(encoding="utf-8")
    assert old in text, f"test fixture text not found in {rel}: {old!r}"
    path.write_text(text.replace(old, new, 1), encoding="utf-8")


def test_real_docs_have_no_drift() -> None:
    assert drift.run(ROOT) == []


def test_changed_envelope_number_fails(copy: Path) -> None:
    edit(copy, drift.CLAUDE, "Pose pose = 12;", "Pose pose = 16;")
    assert any(e.startswith("Envelope") for e in drift.run(copy))


def test_missing_decision_fails(copy: Path) -> None:
    text = (copy / drift.CLAUDE).read_text(encoding="utf-8")
    line = next(l for l in text.splitlines() if l.startswith("| D-29 |"))
    edit(copy, drift.CLAUDE, line + "\n", "")
    assert any(e.startswith("decision IDs") for e in drift.run(copy))


def test_accepted_adr_without_decision_id_is_skipped(copy: Path) -> None:
    text = (copy / drift.ADR_INDEX).read_text(encoding="utf-8")
    row = next(l for l in text.splitlines() if l.startswith("| [0040]"))
    assert "| — |" in row
    assert not any(e.startswith("decision IDs") for e in drift.run(copy))


def test_accepted_adr_with_unknown_decision_id_fails(copy: Path) -> None:
    text = (copy / drift.ADR_INDEX).read_text(encoding="utf-8")
    row = next(l for l in text.splitlines() if l.startswith("| [0040]"))
    edit(copy, drift.ADR_INDEX, row, row.replace("| — |", "| D-40 |", 1))
    assert any("only in accepted ADRs ['D-40']" in e for e in drift.run(copy))


def test_changed_token_fails(copy: Path) -> None:
    edit(copy, drift.TOKENS_CSS, "--accent:#6B9BFF;", "--accent:#6B9BFE;")
    errors = drift.run(copy)
    assert any("CLAUDE.md §20.3" in e for e in errors)
    assert any(e.startswith("tokens.json: accent") for e in errors)


def test_changed_role_cell_fails_even_in_allowlisted_merge(copy: Path) -> None:
    edit(copy, drift.DESIGN, "| Assign sensor units to tenants | Yes |", "| Assign sensor units to tenants | – |")
    assert any("allowlisted merge" in e for e in drift.run(copy))


def test_token_only_in_css_fails(copy: Path) -> None:
    edit(copy, drift.TOKENS_CSS, "--space-7:48px;", "--space-7:48px; --space-8:64px;")
    errors = drift.run(copy)
    assert any("space-8 is in tokens.css but missing from tokens.json" in e for e in errors)


def test_token_only_in_json_is_reported_not_crashing(copy: Path) -> None:
    edit(copy, drift.TOKENS_CSS, "--chart-4:#C9D3DE;", "")
    edit(copy, drift.TOKENS_CSS, "--chart-4:#3D4A58;", "")
    errors = drift.run(copy)
    assert any("color token chart-4 is not in tokens.css" in e for e in errors)


def run_forward_only(migrations: dict[str, str], tmp_path: Path) -> int:
    (tmp_path / "tools").mkdir()
    (tmp_path / "db" / "migrations").mkdir(parents=True)
    shutil.copy(ROOT / "tools" / "check-migrations-forward-only.sh", tmp_path / "tools")
    for name, body in migrations.items():
        (tmp_path / "db" / "migrations" / name).write_text(body, encoding="utf-8")
    script = tmp_path / "tools" / "check-migrations-forward-only.sh"
    return subprocess.run(["bash", str(script)], capture_output=True).returncode


UP = "-- migrate:up\nCREATE TABLE t (id int);\n"


def test_forward_only_accepts_empty_down(tmp_path: Path) -> None:
    body = UP + "-- migrate:down\n-- Forward-only.\n\n"
    assert run_forward_only({"1_a.sql": body}, tmp_path) == 0


def test_forward_only_rejects_down_statement(tmp_path: Path) -> None:
    body = UP + "-- migrate:down\nDROP TABLE t;\n"
    assert run_forward_only({"1_a.sql": body}, tmp_path) == 1


def test_forward_only_rejects_marker_without_space(tmp_path: Path) -> None:
    body = UP + "--migrate:down\nDROP TABLE t;\n"
    assert run_forward_only({"1_a.sql": body}, tmp_path) == 1


def test_token_copy_matches(copy: Path) -> None:
    assert drift.check_token_copy(copy) == []


def test_token_copy_changed_byte_fails(copy: Path) -> None:
    edit(copy, drift.TOKENS_COPY, "--bg-canvas:#0A0E13", "--bg-canvas:#0A0E14")
    assert any(e.startswith("token copy:") for e in drift.run(copy))


def test_token_copy_missing_header_fails(copy: Path) -> None:
    edit(copy, drift.TOKENS_COPY, drift.TOKENS_COPY_HEADER + "\n", "")
    assert any(e.startswith("token copy:") for e in drift.run(copy))


def test_token_copy_missing_fails(copy: Path) -> None:
    (copy / drift.TOKENS_COPY).unlink()
    assert any("is missing" in e for e in drift.check_token_copy(copy))
