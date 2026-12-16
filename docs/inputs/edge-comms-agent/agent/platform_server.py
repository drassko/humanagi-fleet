"""
platform_server.py — Platform-facing gRPC server.

Re-exposes the nav stack's RobotNavigator service on wlan0 (port 50051)
so the API Gateway can issue mission commands. Adds:
  - AuthInterceptor: validates x-api-key metadata on every inbound RPC
  - TLS: optional server-side TLS (cert + key from config)

The servicer translates platform-side requests to nav_client calls.
For StartMission: if mission_json is provided in metadata, writes to disk
via mission_store; otherwise treats mission_file as an absolute path.
"""
from __future__ import annotations

import logging
import threading
from concurrent import futures
from typing import Any

import grpc

from agent.commands import CommandExecutor
from agent.config import Config
from agent.mission_store import MissionStore
from agent.mission_sync_server import MissionSyncServicer, _import_stubs as _import_sync_stubs
from agent.nav_client import NavClient

log = logging.getLogger(__name__)

# Metadata key the API Gateway must include on every RPC.
_API_KEY_HEADER = "x-api-key"


def _import_stubs():
    import robot_navigator_pb2 as nav_pb2  # type: ignore[import]
    import robot_navigator_pb2_grpc as nav_grpc  # type: ignore[import]
    return nav_pb2, nav_grpc


# ---------------------------------------------------------------------------
# Auth interceptor
# ---------------------------------------------------------------------------

class AuthInterceptor(grpc.ServerInterceptor):
    """Rejects RPCs that do not carry a valid x-api-key metadata header."""

    def __init__(self, api_key: str) -> None:
        self._api_key = api_key

    def intercept_service(self, continuation, handler_call_details):
        metadata = dict(handler_call_details.invocation_metadata)
        if metadata.get(_API_KEY_HEADER) != self._api_key:
            def unauthenticated(request, context):
                context.abort(
                    grpc.StatusCode.UNAUTHENTICATED,
                    f"Missing or invalid {_API_KEY_HEADER}",
                )
            return grpc.unary_unary_rpc_method_handler(unauthenticated)
        return continuation(handler_call_details)


# ---------------------------------------------------------------------------
# RobotNavigator servicer (platform-facing)
# ---------------------------------------------------------------------------

class NavigatorServicer:
    """
    Implements RobotNavigatorServicer, delegating all RPCs to NavClient.

    StartMission behaviour:
      1. If the x-mission-json metadata key is present, write the JSON to
         disk via MissionStore and derive the file path from mission_file
         (treated as mission_id).
      2. Otherwise pass mission_file directly to nav_client.start_mission()
         (pre-deployed file path).
    """

    def __init__(
        self,
        nav_client: NavClient,
        mission_store: MissionStore,
        cfg: Config,
    ) -> None:
        self._nav = nav_client
        self._cfg = cfg
        # Command bodies are shared with the outbound CommandChannel (commands.py).
        self._commands = CommandExecutor(nav_client, mission_store)
        nav_pb2, nav_grpc = _import_stubs()
        self._nav_pb2 = nav_pb2
        self._nav_grpc = nav_grpc

    def StartMission(self, request, context):
        metadata = dict(context.invocation_metadata())
        try:
            return self._commands.start_mission(request.mission_file, metadata.get("x-mission-json"))
        except grpc.RpcError as exc:
            log.error("StartMission nav call failed: %s %s", exc.code(), exc.details())
            context.abort(exc.code(), exc.details())

    def CancelMission(self, request, context):
        try:
            return self._commands.cancel_mission()
        except grpc.RpcError as exc:
            log.error("CancelMission nav call failed: %s %s", exc.code(), exc.details())
            context.abort(exc.code(), exc.details())

    def EmergencyStop(self, request, context):
        try:
            return self._commands.emergency_stop(request.reason)
        except grpc.RpcError as exc:
            log.error("EmergencyStop nav call failed: %s %s", exc.code(), exc.details())
            context.abort(exc.code(), exc.details())

    def ClearError(self, request, context):
        try:
            return self._commands.clear_error(request.safety_acknowledged)
        except grpc.RpcError as exc:
            log.error("ClearError nav call failed: %s %s", exc.code(), exc.details())
            context.abort(exc.code(), exc.details())

    def GetStatus(self, request, context):
        try:
            return self._nav.get_status()
        except grpc.RpcError as exc:
            log.error("GetStatus nav call failed: %s %s", exc.code(), exc.details())
            context.abort(exc.code(), exc.details())

    def StatusStream(self, request, context):
        """Proxies the nav stack's StatusStream to the platform caller."""
        import queue as _queue

        q: _queue.Queue = _queue.Queue()
        stop = threading.Event()

        def _on_disconnect():
            stop.set()
        context.add_callback(_on_disconnect)

        def _push(status):
            if not stop.is_set():
                q.put(status)

        # Drain the nav stream in a daemon thread; yield from the queue.
        t = threading.Thread(
            target=self._nav.subscribe_status_stream,
            args=(_push, stop),
            daemon=True,
        )
        t.start()

        try:
            while not stop.is_set() and context.is_active():
                try:
                    status = q.get(timeout=1.0)
                    yield status
                except _queue.Empty:
                    continue
        finally:
            stop.set()

    def ExecuteDebugCommand(self, request, context):
        # Dev/test only — proxied directly.
        _, nav_grpc = _import_stubs()
        channel = grpc.insecure_channel(self._cfg.nav_grpc_addr)
        stub = nav_grpc.RobotNavigatorStub(channel)
        try:
            return stub.ExecuteDebugCommand(request)
        except grpc.RpcError as exc:
            context.abort(exc.code(), exc.details())
        finally:
            channel.close()


# ---------------------------------------------------------------------------
# PlatformServer
# ---------------------------------------------------------------------------

class PlatformServer:
    """Hosts the platform-facing gRPC server (wlan0)."""

    def __init__(
        self,
        nav_client: NavClient,
        mission_store: MissionStore,
        cfg: Config,
    ) -> None:
        self._cfg = cfg
        self._nav_client = nav_client
        self._mission_store = mission_store
        self._server: Any = None

    def start(self) -> None:
        nav_pb2, nav_grpc = _import_stubs()
        _, sync_grpc = _import_sync_stubs()

        servicer = NavigatorServicer(self._nav_client, self._mission_store, self._cfg)
        sync_servicer = MissionSyncServicer(self._cfg)

        self._server = grpc.server(
            futures.ThreadPoolExecutor(max_workers=10),
            interceptors=[AuthInterceptor(self._cfg.robot_api_key)],
        )
        nav_grpc.add_RobotNavigatorServicer_to_server(servicer, self._server)
        sync_grpc.add_MissionSyncServicer_to_server(sync_servicer, self._server)

        if self._cfg.platform_tls_cert and self._cfg.platform_tls_key:
            with open(self._cfg.platform_tls_cert, "rb") as f:
                cert = f.read()
            with open(self._cfg.platform_tls_key, "rb") as f:
                key = f.read()
            credentials = grpc.ssl_server_credentials([(key, cert)])
            self._server.add_secure_port(self._cfg.platform_grpc_addr, credentials)
            log.info(
                "PlatformServer: TLS enabled, listening on %s",
                self._cfg.platform_grpc_addr,
            )
        else:
            self._server.add_insecure_port(self._cfg.platform_grpc_addr)
            log.warning(
                "PlatformServer: TLS disabled (dev mode), listening on %s",
                self._cfg.platform_grpc_addr,
            )

        self._server.start()

    def stop(self, grace: float = 5.0) -> None:
        if self._server is not None:
            self._server.stop(grace)
            log.info("PlatformServer: stopped")
