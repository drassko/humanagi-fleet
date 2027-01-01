"""F-18a: the dispatch folder script (scripts/grant-dispatch-folders.sh) under a
temporary root. Ownership changes need root and are skipped with --prefix."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "grant-dispatch-folders.sh"


def run(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(SCRIPT), "--prefix", str(root), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def test_creates_the_graph_folder_and_opens_the_mission_folder(tmp_path: Path) -> None:
    missions = tmp_path / "home/unitree/missions"
    missions.mkdir(parents=True)
    (missions / "route-a.json").write_text("{}")
    os.chmod(missions, 0o755)
    assert run(tmp_path, "--check").returncode == 1
    done = run(tmp_path)
    assert done.returncode == 0, done.stderr
    graphs = tmp_path / "var/lib/humanagi-graphs"
    assert stat.S_IMODE(graphs.stat().st_mode) == 0o755
    mode = stat.S_IMODE(missions.stat().st_mode)
    assert mode & stat.S_IWGRP
    # The robot's own file is untouched.
    assert (missions / "route-a.json").read_text() == "{}"
    if sys.platform.startswith("linux"):
        # The robots are Linux; BSD ignores a set-group-ID bit set by a non-root user.
        assert mode & stat.S_ISGID
        # Idempotent: nothing left to do.
        assert run(tmp_path, "--check").returncode == 0


def test_reads_the_mission_folder_from_agent_env(tmp_path: Path) -> None:
    env = tmp_path / "home/unitree/edge/edge_comms_agent/agent.env"
    env.parent.mkdir(parents=True)
    env.write_text("SYNC_MISSIONS_DIR=/srv/missions\n")
    (tmp_path / "srv/missions").mkdir(parents=True)
    assert run(tmp_path).returncode == 0
    mode = stat.S_IMODE((tmp_path / "srv/missions").stat().st_mode)
    assert mode & stat.S_IWGRP
