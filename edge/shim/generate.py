"""Generate the code the shim needs (F-41, Detailed Implementation Plan target 11).

1. Runs packages/proto/python/generate.py, so the v1 code exists for the
   editable humanagi-robot-proto dependency.
2. Generates the agent's navigation.v1 stubs from the agent fixture's protos
   (tests/fixtures/edge-comms-agent/proto/) into src/humanagi_shim/_gen/.
3. Rewrites each bare `import x_pb2` in the generated .py and .pyi files to a
   package-relative import, so the stubs work inside humanagi_shim._gen.

Everything under src/humanagi_shim/_gen/ is generated and git-ignored.

Usage: uv run python generate.py
"""

from __future__ import annotations

import re
import runpy
import shutil
import sys
from pathlib import Path

import grpc_tools
from grpc_tools import protoc

HERE = Path(__file__).resolve().parent
PROTO_PROJECT = HERE.parent.parent / "packages" / "proto" / "python"
LEGACY_PROTOS = HERE / "tests" / "fixtures" / "edge-comms-agent" / "proto"
GEN = HERE / "src" / "humanagi_shim" / "_gen"
LEGACY = ("navigation_service.proto", "mission_sync.proto")
BARE_IMPORT = re.compile(r"^import (\w+_pb2)( as \w+)?$", re.MULTILINE)


def generate_v1() -> int:
    """Runs the proto project's own generator, as if called from its folder."""
    try:
        runpy.run_path(str(PROTO_PROJECT / "generate.py"), run_name="__main__")
    except SystemExit as done:
        return int(done.code or 0)
    return 0


def generate_legacy() -> int:
    if GEN.exists():
        shutil.rmtree(GEN)
    GEN.mkdir(parents=True)
    wkt = Path(grpc_tools.__file__).resolve().parent / "_proto"
    code = protoc.main(
        [
            "grpc_tools.protoc",
            f"-I{LEGACY_PROTOS}",
            f"-I{wkt}",
            f"--python_out={GEN}",
            f"--grpc_python_out={GEN}",
            f"--mypy_out={GEN}",
            f"--mypy_grpc_out={GEN}",
            *LEGACY,
        ]
    )
    if code != 0:
        print(f"generate.py: protoc failed with exit code {code}", file=sys.stderr)
        return int(code)
    for path in sorted([*GEN.glob("*.py"), *GEN.glob("*.pyi")]):
        text = path.read_text(encoding="utf-8")
        path.write_text(BARE_IMPORT.sub(r"from . import \1\2", text), encoding="utf-8")
    (GEN / "__init__.py").write_text('"""Generated navigation.v1 stubs (see generate.py)."""\n')
    print(f"generate.py: {len(LEGACY)} legacy files generated into {GEN.relative_to(HERE)}")
    return 0


def main() -> int:
    return generate_v1() or generate_legacy()


if __name__ == "__main__":
    sys.exit(main())
