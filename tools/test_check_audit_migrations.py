"""Tests for check-audit-migrations.sh: clean on the real migrations and on fixtures."""

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "check-audit-migrations.sh"
FIXTURES = ROOT / "tools" / "fixtures" / "audit-migrations"


def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(SCRIPT), *args], capture_output=True, text=True, check=False
    )


def test_real_migrations_pass() -> None:
    result = run()
    assert result.returncode == 0, result.stderr


def test_later_migration_without_audit_change_passes() -> None:
    assert run(str(FIXTURES / "clean")).returncode == 0


def test_unmarked_audit_change_fails() -> None:
    result = run(str(FIXTURES / "unmarked"))
    assert result.returncode == 1
    assert "20261220000000_audit_change.sql:3" in result.stderr


def test_marked_audit_change_passes() -> None:
    result = run(str(FIXTURES / "marked"))
    assert result.returncode == 0, result.stderr


def test_marker_without_reason_fails(tmp_path: Path) -> None:
    (tmp_path / "20261220000000_x.sql").write_text(
        "ALTER TABLE app.audit_heads ADD COLUMN x int; -- audit-reviewed:\n",
        encoding="utf-8",
    )
    assert run(str(tmp_path)).returncode == 1
