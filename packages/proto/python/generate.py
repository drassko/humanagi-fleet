"""Generate the Python code for humanagi.robot.v1 into src/ (F-06).

Deletes and recreates src/, runs grpc_tools.protoc with the mypy-protobuf
plugins over ../humanagi/robot/v1/*.proto, and writes the package __init__.py
files and the py.typed markers. Everything under src/ is generated and
git-ignored.

Usage: uv run python generate.py
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

import grpc_tools
from grpc_tools import protoc

HERE = Path(__file__).resolve().parent
PROTO_ROOT = HERE.parent
SRC = HERE / "src"
PACKAGE = SRC / "humanagi" / "robot" / "v1"


def main() -> int:
    if SRC.exists():
        shutil.rmtree(SRC)
    SRC.mkdir()
    wkt = Path(grpc_tools.__file__).resolve().parent / "_proto"
    protos = sorted(
        str(p.relative_to(PROTO_ROOT)) for p in (PROTO_ROOT / "humanagi/robot/v1").glob("*.proto")
    )
    args = [
        "grpc_tools.protoc",
        f"-I{PROTO_ROOT}",
        f"-I{wkt}",
        f"--python_out={SRC}",
        f"--grpc_python_out={SRC}",
        f"--mypy_out={SRC}",
        f"--mypy_grpc_out={SRC}",
        *protos,
    ]
    code = protoc.main(args)
    if code != 0:
        print(f"generate.py: protoc failed with exit code {code}", file=sys.stderr)
        return int(code)
    for package in (SRC / "humanagi", SRC / "humanagi" / "robot", PACKAGE):
        (package / "__init__.py").touch()
    # PEP 561 markers, so mypy accepts the package where it is installed (F-41).
    for package in (SRC / "humanagi", PACKAGE):
        (package / "py.typed").touch()
    print(f"generate.py: {len(protos)} files generated into {SRC.relative_to(HERE)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
