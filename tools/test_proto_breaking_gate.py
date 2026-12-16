"""Tests for proto_breaking_gate.py, each against a throwaway git repository."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "proto_breaking_gate.py"
MARKER = "[proto-breaking-approved]"
ADR = "docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md"
PROTO = "packages/proto/humanagi/robot/v1/envelope.proto"
ZERO = "0" * 40


class Repo:
    def __init__(self, path: Path) -> None:
        self.path = path
        self.git("init", "-q", "-b", "develop")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "test")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "tag.gpgsign", "false")

    def git(self, *args: str) -> str:
        env = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        result = subprocess.run(
            ["git", "-C", str(self.path), *args],
            capture_output=True,
            text=True,
            check=True,
            env=env,
        )
        return result.stdout.strip()

    def commit(self, message: str, *paths: str) -> str:
        for rel in paths or ("README.md",):
            target = self.path / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("a", encoding="utf-8") as handle:
                handle.write(f"{message}\n")
            self.git("add", rel)
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path: Path) -> Repo:
    r = Repo(tmp_path)
    r.commit("initial", PROTO)
    return r


def gate(repo: Repo, *args: str, tmp_output: Path | None = None) -> dict[str, str]:
    env = {**os.environ}
    env.pop("GITHUB_OUTPUT", None)
    if tmp_output is not None:
        env["GITHUB_OUTPUT"] = str(tmp_output)
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--repo", str(repo.path), *args],
        capture_output=True,
        text=True,
        check=True,
        env=env,
    )
    return dict(line.split("=", 1) for line in result.stdout.splitlines())


def push(repo: Repo, before: str, after: str) -> dict[str, str]:
    return gate(repo, "--event", "push", "--before", before, "--after", after, "--base-sha", "")


def test_marker_and_adr_change_in_one_commit_skips(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit(f"proto: v1 {MARKER}", PROTO, ADR)
    out = push(repo, before, after)
    assert out == {"mode": "skip", "against": f".git#ref={before},subdir=packages/proto"}


def test_marker_only_checks(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit(f"proto: change {MARKER}", PROTO)
    assert push(repo, before, after)["mode"] == "check-previous"


def test_adr_change_only_checks(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit("adr: note", PROTO, ADR)
    assert push(repo, before, after)["mode"] == "check-previous"


def test_tag_present_with_marker_checks_previous_and_tag(repo: Repo) -> None:
    repo.git("tag", "robot-proto-v1-frozen")
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit(f"proto: change {MARKER}", PROTO, ADR)
    out = push(repo, before, after)
    assert out["mode"] == "check-previous-and-tag"
    assert out["against"] == f".git#ref={before},subdir=packages/proto"


def test_push_of_several_commits_with_marker_in_the_middle_skips(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    repo.commit("first", PROTO)
    repo.commit(f"middle {MARKER}", PROTO, ADR)
    after = repo.commit("last", PROTO)
    assert push(repo, before, after)["mode"] == "skip"


def test_new_branch_compares_against_merge_base_with_develop(repo: Repo) -> None:
    base = repo.git("rev-parse", "HEAD")
    repo.git("update-ref", "refs/remotes/origin/develop", base)
    repo.git("checkout", "-q", "-b", "feature")
    after = repo.commit("feature work", PROTO)
    out = push(repo, ZERO, after)
    assert out == {"mode": "check-previous", "against": f".git#ref={base},subdir=packages/proto"}


def test_new_branch_with_empty_before(repo: Repo) -> None:
    base = repo.git("rev-parse", "HEAD")
    repo.git("update-ref", "refs/remotes/origin/develop", base)
    after = repo.commit("work", PROTO)
    out = gate(repo, "--event", "push", "--before", "", "--after", after)
    assert out["against"] == f".git#ref={base},subdir=packages/proto"


def test_pull_request_compares_against_base_sha(repo: Repo) -> None:
    base = repo.git("rev-parse", "HEAD")
    after = repo.commit("pr work", PROTO)
    out = gate(repo, "--event", "pull_request", "--before", "", "--after", after, "--base-sha", base)
    assert out == {"mode": "check-previous", "against": f".git#ref={base},subdir=packages/proto"}


def test_marker_and_adr_change_in_different_commits_checks(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    repo.commit(f"proto {MARKER}", PROTO)
    after = repo.commit("adr", ADR)
    assert push(repo, before, after)["mode"] == "check-previous"


def test_no_tag_and_no_marker_checks_previous(repo: Repo) -> None:
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit("ordinary change", PROTO)
    assert push(repo, before, after)["mode"] == "check-previous"


def test_writes_github_output(repo: Repo, tmp_path: Path) -> None:
    before = repo.git("rev-parse", "HEAD")
    after = repo.commit("ordinary change", PROTO)
    output = tmp_path / "github_output"
    gate(repo, "--event", "push", "--before", before, "--after", after, tmp_output=output)
    assert output.read_text(encoding="utf-8") == (
        f"mode=check-previous\nagainst=.git#ref={before},subdir=packages/proto\n"
    )
