#!/usr/bin/env python3
"""Fail when TypeScript code outside the live bus uses NOTIFY or LISTEN (F-09).

The publisher interface (`LiveBus`, `@humanagi/shared/live`) is the only way
services publish or subscribe to live events (ADR-0011, CLAUDE.md §2 rule 19),
so a phase 2 broker can replace LISTEN/NOTIFY without changing callers. Only
`packages/db/src/live-pg.ts` (@humanagi/db, ADR-0044; moved there by F-08) may send `pg_notify`, `NOTIFY` or `LISTEN`.

The check looks inside string and template literals only, after removing
comments, so prose ("LISTEN/NOTIFY") and code such as `app.listen` or
`addEventListener` do not match. Test code is excluded.

Usage: python3 tools/check_live_events.py [--root PATH]
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ALLOWED = {"packages/db/src/live-pg.ts"}
SKIP_DIRS = {"node_modules", "dist", "gen", "coverage", ".git", "test", "e2e", "storybook-static"}
PATTERNS = [
    re.compile(r"pg_notify\s*\(", re.IGNORECASE),
    # A statement: the keyword, then a channel name, a quoted name or a ${placeholder}.
    re.compile(r"\b(LISTEN|NOTIFY)\s+[a-z_\"'$]", re.IGNORECASE),
]
# A string or template literal, or a comment (dropped).
TOKENS = re.compile(
    r"""//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`""",
    re.DOTALL,
)


def is_test(path: Path) -> bool:
    name = path.name
    return name.endswith(".test.ts") or name.endswith(".spec.ts") or name.endswith(".test.tsx")


def literals(source: str) -> list[tuple[int, str]]:
    """Every string or template literal with its line number; comments are skipped."""
    found = []
    for match in TOKENS.finditer(source):
        text = match.group(0)
        if text.startswith("//") or text.startswith("/*"):
            continue
        found.append((source.count("\n", 0, match.start()) + 1, text))
    return found


def violations(root: Path) -> list[str]:
    errors = []
    for path in sorted(root.rglob("*.ts*")):
        if path.suffix not in {".ts", ".tsx"}:
            continue
        rel = path.relative_to(root)
        if set(rel.parts[:-1]) & SKIP_DIRS or is_test(path) or rel.as_posix() in ALLOWED:
            continue
        for line, text in literals(path.read_text(encoding="utf-8")):
            if any(p.search(text) for p in PATTERNS):
                errors.append(
                    f"{rel.as_posix()}:{line}: NOTIFY/LISTEN outside the live bus; "
                    "publish and subscribe through LiveBus (F-09)"
                )
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", default=".", help="repository root (default: .)")
    args = parser.parse_args(argv)
    errors = violations(Path(args.root))
    for error in errors:
        print(error, file=sys.stderr)
    if errors:
        return 1
    print("Live events check: NOTIFY and LISTEN only in the live bus.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
