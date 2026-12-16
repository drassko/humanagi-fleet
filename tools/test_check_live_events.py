"""Tests for check_live_events.py, on throwaway trees and the real repository."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "check_live_events.py"


def run(root: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), "--root", str(root)], capture_output=True, text=True, check=False
    )


def write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_the_repository_passes() -> None:
    result = run(ROOT)
    assert result.returncode == 0, result.stderr


def test_a_clean_tree_passes(tmp_path: Path) -> None:
    write(tmp_path, "services/api/src/a.ts", 'export const a = "hello";\n')
    assert run(tmp_path).returncode == 0


def test_pg_notify_outside_the_bus_fails(tmp_path: Path) -> None:
    write(tmp_path, "services/api/src/routes/x.ts", 'await q.query("SELECT pg_notify($1, $2)", [c, p]);\n')
    result = run(tmp_path)
    assert result.returncode == 1
    assert "services/api/src/routes/x.ts:1" in result.stderr


def test_listen_in_a_template_fails(tmp_path: Path) -> None:
    write(tmp_path, "services/robot-link/src/y.ts", "await client.query(`LISTEN ${channel}`);\n")
    assert run(tmp_path).returncode == 1


def test_notify_statement_fails(tmp_path: Path) -> None:
    write(tmp_path, "packages/shared/src/z.ts", "const sql = 'NOTIFY hf_live_robot';\n")
    assert run(tmp_path).returncode == 1


def test_the_live_bus_itself_is_allowed(tmp_path: Path) -> None:
    write(tmp_path, "services/api/src/db/live-pg.ts", 'await c.query(`LISTEN ${ch}`); q.query("SELECT pg_notify($1)");\n')
    assert run(tmp_path).returncode == 0


def test_comments_and_code_do_not_match(tmp_path: Path) -> None:
    write(
        tmp_path,
        "services/api/src/index.ts",
        "// LISTEN/NOTIFY now, a broker later (ADR-0011)\n"
        "/* NOTIFY hf_live_robot is sent by the bus */\n"
        "await app.listen({ port: 8443 });\n"
        'window.addEventListener("online", reload);\n'
        'const label = "LISTEN/NOTIFY";\n',
    )
    result = run(tmp_path)
    assert result.returncode == 0, result.stderr


def test_test_files_are_excluded(tmp_path: Path) -> None:
    write(tmp_path, "services/api/test/db/live.int.test.ts", 'q.query("SELECT pg_notify($1, $2)");\n')
    write(tmp_path, "apps/console/e2e/auth/live.spec.ts", "sql(\"SELECT pg_notify('hf_live_test', 'x')\");\n")
    write(tmp_path, "services/api/src/live/route.test.ts", 'q.query("NOTIFY hf_live_test");\n')
    assert run(tmp_path).returncode == 0
