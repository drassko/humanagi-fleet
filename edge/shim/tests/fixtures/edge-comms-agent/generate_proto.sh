#!/usr/bin/env bash
# generate_proto.sh — Generate Python gRPC stubs from all proto files.
# Run from the edge_comms_agent/ directory.
# Requires grpcio-tools to be installed (in venv or system Python).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PYTHON="${PYTHON:-python3}"

generate() {
    local proto_file="$1"
    echo "Generating gRPC stubs from proto/${proto_file} → generated/"
    "$PYTHON" -m grpc_tools.protoc \
        --proto_path=proto \
        --python_out=generated \
        --grpc_python_out=generated \
        "proto/${proto_file}"
}

generate ingest.proto
generate robot_navigator.proto
generate navigation_service.proto
generate mission_sync.proto

# Ensure __init__.py exists (may be overwritten by protoc in some versions)
touch generated/__init__.py

echo "Done. Generated files:"
ls generated/
