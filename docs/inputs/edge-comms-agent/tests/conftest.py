"""Make the agent package and the generated gRPC stubs importable from tests.

Mirrors main.py, which puts generated/ on sys.path before importing agent.*.
Stubs come from generate_proto.sh (they are not committed).
"""
import os
import sys

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _ROOT)
sys.path.insert(0, os.path.join(_ROOT, "generated"))


def make_config(tmp_path, **over):
    """A complete Config for tests; override any field by keyword."""
    from agent.config import Config

    base = dict(
        robot_id="TEST-ROBOT",
        robot_api_key="k",
        ingest_grpc_addr="127.0.0.1:1",
        upload_queue_dir=str(tmp_path / "queue"),
        chunk_size_bytes=1024,
        max_upload_retries=1,
        tls_enabled=False,
        tls_ca_cert=None,
        log_level="INFO",
        nav_grpc_addr="127.0.0.1:1",
        api_gateway_addr="127.0.0.1:1",
        platform_grpc_addr="127.0.0.1:0",
        missions_dir=str(tmp_path / "agent_missions"),
        sync_missions_dir=str(tmp_path / "missions"),
        sync_poses_dir=str(tmp_path / "poses"),
        platform_tls_cert=None,
        platform_tls_key=None,
        gateway_api_key="gw-key",
        robot_secret="s" * 64,
        done_retention_days=7,
        fallback_scan_interval_s=0,
    )
    base.update(over)
    return Config(**base)
