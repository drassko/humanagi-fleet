#!/usr/bin/env python3
"""Decide how CI runs `buf breaking` on packages/proto (F-06, ADR-0041).

Modes, written to $GITHUB_OUTPUT as `mode` and `against`:

- skip: the tag robot-proto-v1-frozen does not exist yet, and one single
  commit in the range both has [proto-breaking-approved] in its message and
  changes docs/adr/0041-*.md. This is the pre-freeze exception.
- check-previous-and-tag: the tag exists. CI compares against the previous
  state and against the tag, with no exceptions.
- check-previous: otherwise. CI compares against the previous state.

`against` is the previous state as a buf input:
- push: .git#ref=<before>,subdir=packages/proto;
- push of a new branch (before is all zeros): the merge base with origin/develop;
- pull request: .git#ref=<base-sha>,subdir=packages/proto.

Usage: python3 tools/proto_breaking_gate.py --event push --before SHA --after SHA
       python3 tools/proto_breaking_gate.py --event pull_request --after SHA --base-sha SHA
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

FREEZE_TAG = "robot-proto-v1-frozen"
MARKER = "[proto-breaking-approved]"
ADR_PATH = re.compile(r"^docs/adr/0041-[^/]*\.md$")
DEVELOP = "origin/develop"
SUBDIR = "packages/proto"
ZERO_SHA = re.compile(r"^0+$")


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, check=True
    )
    return result.stdout


def tag_exists(repo: Path) -> bool:
    return git(repo, "tag", "-l", FREEZE_TAG).strip() == FREEZE_TAG


def previous_state(repo: Path, event: str, before: str, after: str, base_sha: str) -> str:
    """The commit to compare against, and the start of the commit range."""
    if event == "pull_request":
        if not base_sha:
            raise SystemExit("proto_breaking_gate: --base-sha is required for pull_request")
        return base_sha
    if not before or ZERO_SHA.match(before):
        return git(repo, "merge-base", DEVELOP, after).strip()
    return before


def approved_commit(repo: Path, start: str, after: str) -> str | None:
    """The first commit in start..after that carries the marker and changes ADR-0041."""
    for sha in git(repo, "rev-list", f"{start}..{after}").split():
        message = git(repo, "log", "-1", "--format=%B", sha)
        if MARKER not in message:
            continue
        paths = git(repo, "show", "--format=", "--name-only", sha).split()
        if any(ADR_PATH.match(path) for path in paths):
            return sha
    return None


def decide(repo: Path, event: str, before: str, after: str, base_sha: str) -> tuple[str, str]:
    start = previous_state(repo, event, before, after, base_sha)
    against = f".git#ref={start},subdir={SUBDIR}"
    if tag_exists(repo):
        return "check-previous-and-tag", against
    if approved_commit(repo, start, after):
        return "skip", against
    return "check-previous", against


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--event", required=True)
    # Empty on events that do not set them (GitHub expands a missing value to "").
    parser.add_argument("--before", nargs="?", const="", default="")
    parser.add_argument("--after", required=True)
    parser.add_argument("--base-sha", nargs="?", const="", default="")
    parser.add_argument("--repo", default=".", help="repository root (default: .)")
    args = parser.parse_args(argv)

    mode, against = decide(Path(args.repo), args.event, args.before, args.after, args.base_sha)
    lines = f"mode={mode}\nagainst={against}\n"
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(lines)
    sys.stdout.write(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main())
