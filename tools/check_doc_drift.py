#!/usr/bin/env python3
"""Fail when CLAUDE.md and the documents it copies have drifted apart.

CLAUDE.md deliberately repeats parts of the Architecture Design Document and the
design system (CLAUDE.md, "Source of truth"). This check compares the repeated
tables and blocks that can be compared mechanically. Prose still needs a read.

Intentional differences are listed, with a reason, in doc-drift-allowlist.json.

Usage: python3 tools/check_doc_drift.py [--root PATH]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

CLAUDE = "CLAUDE.md"
DESIGN = "docs/architecture/architecture-design.md"
ADR_INDEX = "docs/adr/README.md"
TOKENS_CSS = "docs/design-system/tokens.css"
TOKENS_JSON = "docs/design-system/tokens.json"
ALLOWLIST = "tools/doc-drift-allowlist.json"
TOKENS_COPY = "packages/design-system/src/styles/tokens.css"
TOKENS_COPY_HEADER = "/* GENERATED from docs/design-system/tokens.css by sync-tokens.ts. Do not edit. */"


# ---------- markdown helpers ----------

def section(text: str, heading_prefix: str) -> str:
    """Text of the CLAUDE.md section whose heading starts with heading_prefix."""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if line.startswith(heading_prefix):
            level = len(line) - len(line.lstrip("#"))
            out = []
            for nxt in lines[i + 1 :]:
                if nxt.startswith("#") and len(nxt) - len(nxt.lstrip("#")) <= level:
                    break
                out.append(nxt)
            return "\n".join(out)
    raise ValueError(f"section not found: {heading_prefix!r}")


def after(text: str, marker: str) -> str:
    """Text after the first line that starts with marker."""
    idx = text.find("\n" + marker)
    if idx < 0 and not text.startswith(marker):
        raise ValueError(f"marker not found: {marker!r}")
    return text[idx + 1 :] if idx >= 0 else text


def first_table(text: str) -> tuple[list[str], list[list[str]]]:
    """Header cells and body rows of the first markdown table in text."""
    rows: list[list[str]] = []
    started = False
    for line in text.splitlines():
        if line.startswith("|"):
            started = True
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
                continue
            rows.append(cells)
        elif started:
            break
    if not rows:
        raise ValueError("no table found")
    return rows[0], rows[1:]


def clean(cell: str) -> str:
    cell = re.sub(r"\*\(.*?\)\*", "", cell)  # *(hypertable)*
    cell = cell.replace("`", "").replace("\\_", "_")
    return re.sub(r"\s+", " ", cell).strip()


def first_code_name(cell: str) -> str:
    m = re.search(r"`([^`]+)`", cell)
    return m.group(1) if m else clean(cell).split(" ")[0]


# ---------- the checks ----------

DECISION_ID = re.compile(r"D-\d+")


def check_decisions(claude: str, design: str, adr_index: str) -> list[str]:
    c = {r[0] for r in first_table(section(claude, "## 17."))[1]}
    d = {r[0] for r in first_table(after(design, "*Table 24 "))[1]}
    _, rows = first_table(after(adr_index, "## Index"))
    # Only rows that carry a decision ID: an ADR that refines existing
    # decisions without one of its own (ADR-0040) has "—" in that column.
    a = {
        r[1]
        for r in rows
        if len(r) > 4 and r[4].startswith("Accepted") and DECISION_ID.fullmatch(r[1])
    }
    errors = []
    for name, ids in (("design document Table 24", d), ("accepted ADRs", a)):
        if c != ids:
            errors.append(f"decision IDs: CLAUDE.md §17 vs {name}: only in CLAUDE.md {sorted(c - ids)}, "
                          f"only in {name} {sorted(ids - c)}")
    return errors


def expand_nfr(cell: str) -> set[str]:
    m = re.fullmatch(r"NFR-(\d+)/(\d+)", cell)
    return {f"NFR-{m.group(1)}", f"NFR-{m.group(2)}"} if m else {cell}


def check_nfrs(claude: str, design: str) -> list[str]:
    c: set[str] = set()
    for r in first_table(section(claude, "## 19."))[1]:
        c |= expand_nfr(r[0])
    d = {r[0] for r in first_table(after(design, "*Table 3 "))[1]}
    if c != d:
        return [f"NFR IDs: only in CLAUDE.md {sorted(c - d)}, only in design document {sorted(d - c)}"]
    return []


def check_roles(claude: str, design: str, allow: list[dict[str, object]]) -> list[str]:
    ch, crows = first_table(section(claude, "## 6."))
    dh, drows = first_table(after(design, "*Table 9 "))
    errors = []
    if ch[1:] != dh[1:]:
        errors.append(f"roles: column headers differ: {ch[1:]} vs {dh[1:]}")
    c = {clean(r[0]): [clean(x) for x in r[1:]] for r in crows}
    d = {clean(r[0]): [clean(x) for x in r[1:]] for r in drows}
    for entry in allow:
        if entry.get("check") != "roles":
            continue
        merged = str(entry["claude_row"])
        parts = [str(p) for p in entry["design_rows"]]  # type: ignore[union-attr]
        if merged in c and all(p in d for p in parts):
            for p in parts:
                if d[p] != c[merged]:
                    errors.append(f"roles: allowlisted merge {merged!r} no longer matches {p!r}")
                del d[p]
            del c[merged]
    for cap in sorted(set(c) | set(d)):
        if cap not in d:
            errors.append(f"roles: capability only in CLAUDE.md: {cap!r}")
        elif cap not in c:
            errors.append(f"roles: capability only in design document: {cap!r}")
        elif c[cap] != d[cap]:
            errors.append(f"roles: {cap!r} differs: {c[cap]} vs {d[cap]}")
    return errors


ENVELOPE_FIELD = re.compile(r"^\s*([\w.]+)\s+(\w+)\s*=\s*(\d+)\s*;")


def envelope(text: str) -> dict[str, tuple[str, int]]:
    start = text.index("message Envelope {")
    fields: dict[str, tuple[str, int]] = {}
    depth = 0
    for line in text[start:].splitlines():
        depth += line.count("{") - line.count("}")
        m = ENVELOPE_FIELD.match(line)
        if m and m.group(1) != "oneof":
            fields[m.group(2)] = (m.group(1), int(m.group(3)))
        if depth == 0 and fields:
            break
    return fields


def check_envelope(claude: str, design: str) -> list[str]:
    c, d = envelope(claude), envelope(design)
    if c == d:
        return []
    diff = sorted(k for k in set(c) | set(d) if c.get(k) != d.get(k))
    return [f"Envelope: fields differ: " + ", ".join(f"{k}: {c.get(k)} vs {d.get(k)}" for k in diff)]


def check_containers(claude: str, design: str) -> list[str]:
    c = {first_code_name(r[0]) for r in first_table(section(claude, "## 3."))[1]}
    d = {first_code_name(r[0]) for r in first_table(after(design, "*Table 4 "))[1]}
    if c != d:
        return [f"containers: only in CLAUDE.md {sorted(c - d)}, only in design document {sorted(d - c)}"]
    return []


def entities(rows: list[list[str]]) -> set[str]:
    return {clean(n) for r in rows for n in r[0].split(",")}


def check_entities(claude: str, design: str) -> list[str]:
    c = entities(first_table(section(claude, "## 15."))[1])
    d = entities(first_table(after(design, "*Table 19 "))[1])
    if c != d:
        return [f"entities: only in CLAUDE.md {sorted(c - d)}, only in design document {sorted(d - c)}"]
    return []


def css_normalise(css: str) -> str:
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    return re.sub(r"\s+", "", css)


def check_token_block(claude: str, tokens_css: str) -> list[str]:
    m = re.search(r"```css\n(.*?)```", section(claude, "### 20.3"), re.S)
    if not m:
        return ["tokens: no css block in CLAUDE.md §20.3"]
    if css_normalise(m.group(1)) != css_normalise(tokens_css):
        return ["tokens: CLAUDE.md §20.3 differs from docs/design-system/tokens.css"]
    return []


def css_blocks(css: str) -> dict[str, dict[str, str]]:
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    out: dict[str, dict[str, str]] = {}
    for selector, body in re.findall(r"([^{}]+)\{([^}]*)\}", css):
        out[selector.strip()] = {k: v.strip() for k, v in re.findall(r"--([\w-]+)\s*:\s*([^;]+);", body)}
    return out


def as_json_value(css_value: str) -> str:
    m = re.fullmatch(r"var\(--([\w-]+)\)", css_value)
    return "{" + m.group(1) + "}" if m else css_value


def check_tokens_json(tokens_css: str, tokens_json: str) -> list[str]:
    """Compares tokens.json with tokens.css in both directions, by token name."""
    blocks = css_blocks(tokens_css)
    dark = blocks[':root, [data-theme="dark"]']
    light = blocks['[data-theme="light"]']
    common = blocks[":root"]
    data = json.loads(tokens_json)
    errors: list[str] = []

    def compare_names(group: str, in_json: set[str], in_css: set[str]) -> None:
        for name in sorted(in_css - in_json):
            errors.append(f"tokens.json: {group} token {name} is in tokens.css but missing from tokens.json")
        for name in sorted(in_json - in_css):
            errors.append(f"tokens.json: {group} token {name} is not in tokens.css")

    for name in sorted(set(dark) ^ set(light)):
        errors.append(f"tokens.css: {name} is defined in only one theme")

    themed = (set(dark) & set(light)) - {"shadow-overlay"}
    colors = {tok["name"]: tok["value"] for tok in data["color"]["tokens"]}
    compare_names("color", set(colors), themed)
    for name in sorted(set(colors) & themed):
        d, l = as_json_value(dark[name]), as_json_value(light[name])
        expected: object = d if d.startswith("{") and d == l else {"dark": d, "light": l}
        if colors[name] != expected:
            errors.append(f"tokens.json: {name} = {colors[name]} but tokens.css says {expected}")

    sizes = {tok["name"]: tok["value"] for group in ("spacing", "radius", "size") for tok in data[group]["tokens"]}
    compare_names("spacing/radius/size", set(sizes), set(common) - {"font-sans", "font-mono"})
    for name in sorted(set(sizes) & set(common)):
        if common[name] != sizes[name]:
            errors.append(f"tokens.json: {name} = {sizes[name]} but tokens.css says {common[name]}")

    shadow = data["shadow"]["tokens"][0]["value"]
    if shadow != {"dark": dark.get("shadow-overlay"), "light": light.get("shadow-overlay")}:
        errors.append("tokens.json: shadow-overlay differs from tokens.css")
    fam = data["type"]["families"]
    if fam != {"sans": common.get("font-sans"), "mono": common.get("font-mono")}:
        errors.append("tokens.json: font families differ from tokens.css")
    return errors


def check_token_copy(root: Path) -> list[str]:
    """The design-system package's tokens are a generated copy of tokens.css (F-01, R2)."""
    fix = "run `pnpm --filter @humanagi/design-system sync:tokens`"
    try:
        copy = (root / TOKENS_COPY).read_bytes()
    except FileNotFoundError:
        return [f"token copy: {TOKENS_COPY} is missing; {fix}"]
    expected = (TOKENS_COPY_HEADER + "\n").encode("utf-8") + (root / TOKENS_CSS).read_bytes()
    if copy != expected:
        return [f"token copy: {TOKENS_COPY} differs from {TOKENS_CSS}; {fix}"]
    return []


def run(root: Path) -> list[str]:
    read = lambda p: (root / p).read_text(encoding="utf-8")  # noqa: E731
    claude, design = read(CLAUDE), read(DESIGN)
    allow_path = root / ALLOWLIST
    allow = json.loads(allow_path.read_text(encoding="utf-8"))["entries"] if allow_path.exists() else []
    errors: list[str] = []
    errors += check_decisions(claude, design, read(ADR_INDEX))
    errors += check_nfrs(claude, design)
    errors += check_roles(claude, design, allow)
    errors += check_envelope(claude, design)
    errors += check_containers(claude, design)
    errors += check_entities(claude, design)
    errors += check_token_block(claude, read(TOKENS_CSS))
    errors += check_tokens_json(read(TOKENS_CSS), read(TOKENS_JSON))
    errors += check_token_copy(root)
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    errors = run(parser.parse_args().root)
    for e in errors:
        print(f"DRIFT: {e}", file=sys.stderr)
    if errors:
        print(f"{len(errors)} difference(s). Fix both copies in the same PR (CLAUDE.md, 'Source of truth').",
              file=sys.stderr)
        return 1
    print("Documentation drift check: no differences.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
