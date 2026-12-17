"""
command_channel.py — Outbound command channel to the API Gateway.

The agent dials NavigationService.CommandChannel on API_GATEWAY_ADDR (same
TLS/CA/x-api-key as UpdateStatus), says Hello{robot_id}, and keeps the stream
open. The gateway sends PlatformCommands for THIS robot down it; each is
answered on the same stream with its request_id (MULTI_ROBOT_PLAN.md §5.4).
The platform therefore never needs this robot's IP address.

  - Commands run on a small worker pool, so an emergency stop is never stuck
    behind a slow StartMission or a mission sync.
  - Command bodies are commands.CommandExecutor — identical to the inbound
    PlatformServer path. Sync reads the same files as MissionSync.
  - On any stream failure: reconnect with exponential backoff (1 s → 30 s,
    ±50 % jitter). Keepalive pings detect a dead link and hold NAT entries open.
  - Nothing is queued across a reconnect: a command is only ever executed when
    it arrives on a live stream; the gateway fails it immediately otherwise.
  - Never execute late: bytes the gateway wrote can still arrive long after it
    gave up (a Wi-Fi drop parks them in TCP buffers). Each command carries the
    gateway's issued_at_ms + ttl_ms; CommandClock estimates how late it arrived
    without trusting either wall clock, and a command past its TTL is refused,
    not executed (emergency_stop excepted — stopping is always safe).
"""
from __future__ import annotations

import logging
import queue
import random
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Iterator, Optional

import grpc

from agent.commands import CommandExecutor
from agent.config import Config
from agent.mission_files import iter_sync_files
from agent.status_bridge import _make_gateway_channel

log = logging.getLogger(__name__)

AGENT_VERSION = "edge-comms-agent/multi-robot-p1"

_MAX_MSG = 32 * 1024 * 1024

# Must stay compatible with the gateway's server keepalive (nav-service-server.ts).
CHANNEL_OPTIONS = [
    ("grpc.keepalive_time_ms", 10_000),
    ("grpc.keepalive_timeout_ms", 20_000),
    ("grpc.keepalive_permit_without_calls", 1),
    ("grpc.http2.max_pings_without_data", 0),
    ("grpc.max_receive_message_length", _MAX_MSG),
    ("grpc.max_send_message_length", _MAX_MSG),
]

_INITIAL_BACKOFF_S = 1.0
_MAX_BACKOFF_S = 30.0

_CLOSE = object()  # ends the request iterator


def _import_stubs():
    import navigation_service_pb2 as ns_pb2  # type: ignore[import]
    import navigation_service_pb2_grpc as ns_grpc  # type: ignore[import]
    import mission_sync_pb2 as sync_pb2  # type: ignore[import]
    return ns_pb2, ns_grpc, sync_pb2


def next_backoff(current: float) -> float:
    return min(current * 2, _MAX_BACKOFF_S)


def jittered(delay: float) -> float:
    return max(0.1, delay + delay * 0.5 * (2 * random.random() - 1))


class CommandClock:
    """Estimates how late a gateway message arrived, per stream.

    Clocks are not assumed to agree. Every message carries the gateway's
    issued_at_ms; sample = issued_at_ms − local monotonic receive time equals
    (clock offset − transit delay), so the MAX sample is the least-delayed one
    and the best offset estimate. A message's lateness is how much more delayed
    it was than that best sample. A drift allowance decays the estimate over
    time so an unsynchronised robot clock never makes the guard stricter.
    """

    DRIFT_PER_MS = 1e-4  # 100 ppm — far above a real crystal's drift

    def __init__(self, now_ms: Callable[[], float] = lambda: time.monotonic() * 1000.0) -> None:
        self._now_ms = now_ms
        self._best: Optional[float] = None   # best (max) offset sample
        self._best_at = 0.0                  # local time it was taken

    def _decayed(self, at: float) -> Optional[float]:
        if self._best is None:
            return None
        return self._best - self.DRIFT_PER_MS * (at - self._best_at)

    def observe(self, issued_at_ms: int) -> None:
        if not issued_at_ms:
            return
        at = self._now_ms()
        sample = issued_at_ms - at
        current = self._decayed(at)
        if current is None or sample >= current:
            self._best, self._best_at = sample, at
        else:
            self._best, self._best_at = current, at

    def lateness_ms(self, issued_at_ms: int) -> Optional[float]:
        """How much later than the best-case transit this message arrived. Call
        observe() first. None when it cannot be judged (no timestamp)."""
        if not issued_at_ms:
            return None
        at = self._now_ms()
        best = self._decayed(at)
        if best is None:
            return None
        return max(0.0, (at - issued_at_ms) + best)


class CommandHandler:
    """Turns one PlatformCommand into the RobotMessages that answer it.

    Network-free so it can be unit-tested; `emit` receives each answer.
    """

    def __init__(self, executor: CommandExecutor, cfg: Config, ns_pb2: Any, sync_pb2: Any) -> None:
        self._exec = executor
        self._cfg = cfg
        self._ns = ns_pb2
        self._sync = sync_pb2

    def refuse_if_late(self, cmd: Any, lateness_ms: Optional[float], emit: Callable[[Any], None]) -> bool:
        """True (and answers success=false) if the command must not run."""
        body = cmd.WhichOneof("body")
        ttl = cmd.ttl_ms
        if body == "emergency_stop" or ttl <= 0 or lateness_ms is None or lateness_ms <= ttl:
            return False
        log.warning(
            "CommandChannel: NOT executing %s (request_id=%s) — it arrived %.1fs late (limit %.1fs); "
            "the platform has already reported it as unanswered",
            body, cmd.request_id, lateness_ms / 1000, ttl / 1000,
        )
        emit(self._result(
            cmd.request_id, False,
            f"expired: arrived {lateness_ms / 1000:.1f}s late (limit {ttl / 1000:.1f}s), not executed",
        ))
        return True

    def handle(self, cmd: Any, emit: Callable[[Any], None]) -> None:
        body = cmd.WhichOneof("body")
        rid = cmd.request_id
        if body == "sync_missions":
            self._sync_missions(rid, emit)
            return

        try:
            if body == "start_mission":
                res = self._exec.start_mission(cmd.start_mission.mission_file)
            elif body == "cancel_mission":
                res = self._exec.cancel_mission()
            elif body == "emergency_stop":
                res = self._exec.emergency_stop(cmd.emergency_stop.reason)
            elif body == "clear_error":
                res = self._exec.clear_error(cmd.clear_error.safety_acknowledged)
            else:
                log.warning("CommandChannel: unsupported command %r (request_id=%s)", body, rid)
                emit(self._result(rid, False, f"unsupported command: {body}"))
                return
        except grpc.RpcError as exc:
            log.error("CommandChannel: %s nav call failed: %s %s", body, exc.code(), exc.details())
            emit(self._result(rid, False, f"nav stack error: {exc.code().name} {exc.details()}"))
            return
        except Exception as exc:  # never leave the platform waiting for a timeout
            log.exception("CommandChannel: %s failed", body)
            emit(self._result(rid, False, f"agent error: {exc}"))
            return

        emit(self._result(
            rid,
            bool(res.success),
            getattr(res, "error_message", "") or "",
            getattr(res, "run_id", "") or "",
        ))

    def _sync_missions(self, rid: str, emit: Callable[[Any], None]) -> None:
        count = 0
        try:
            for f in iter_sync_files(self._cfg.sync_missions_dir, self._cfg.sync_poses_dir):
                emit(self._ns.RobotMessage(sync_file=self._ns.SyncFile(
                    request_id=rid,
                    file=self._sync.SyncedFile(kind=f.kind, name=f.name, content=f.content),
                )))
                count += 1
        except Exception as exc:
            log.exception("CommandChannel: mission sync failed")
            emit(self._ns.RobotMessage(sync_done=self._ns.SyncDone(
                request_id=rid, file_count=count, error_message=str(exc) or "sync failed",
            )))
            return
        log.info("CommandChannel: mission sync sent %d file(s)", count)
        emit(self._ns.RobotMessage(sync_done=self._ns.SyncDone(request_id=rid, file_count=count)))

    def _result(self, rid: str, success: bool, error: str = "", run_id: str = "") -> Any:
        return self._ns.RobotMessage(command_result=self._ns.CommandResult(
            request_id=rid, success=success, error_message=error, run_id=run_id,
        ))


class CommandChannel:
    """Keeps one CommandChannel stream to the gateway open. Run via run(stop_event)."""

    def __init__(
        self,
        executor: CommandExecutor,
        cfg: Config,
        channel_factory: Optional[Callable[[], grpc.Channel]] = None,
        max_workers: int = 4,
    ) -> None:
        self._cfg = cfg
        self._ns, self._ns_grpc, sync_pb2 = _import_stubs()
        self._handler = CommandHandler(executor, cfg, self._ns, sync_pb2)
        self._channel_factory = channel_factory or (lambda: _make_gateway_channel(cfg, CHANNEL_OPTIONS))
        self._max_workers = max_workers
        self._connected = threading.Event()

    def is_connected(self) -> bool:
        return self._connected.is_set()

    def run(self, stop_event: threading.Event) -> None:
        backoff = _INITIAL_BACKOFF_S
        failures = 0
        log.info("CommandChannel: starting (gateway=%s, TLS=%s, robot_id=%s)",
                 self._cfg.api_gateway_addr, self._cfg.tls_enabled, self._cfg.robot_id)

        while not stop_event.is_set():
            was_up = self._session(stop_event)
            if stop_event.is_set():
                break
            if was_up:
                backoff = _INITIAL_BACKOFF_S
                failures = 0
            failures += 1
            delay = jittered(backoff)
            emit = log.warning if failures == 1 or failures % 10 == 0 else log.debug
            emit("CommandChannel: reconnecting in %.1fs (attempt %d)", delay, failures)
            stop_event.wait(timeout=delay)
            backoff = next_backoff(backoff)

        log.info("CommandChannel: stopped")

    def _session(self, stop_event: threading.Event) -> bool:
        """One stream lifetime. Returns True if the gateway accepted it."""
        outbox: "queue.Queue[Any]" = queue.Queue()
        channel = self._channel_factory()
        stub = self._ns_grpc.NavigationServiceStub(channel)
        pool = ThreadPoolExecutor(max_workers=self._max_workers, thread_name_prefix="cmd")
        clock = CommandClock()  # per stream: a new connection is a new delay baseline
        accepted = False

        def requests() -> Iterator[Any]:
            yield self._ns.RobotMessage(hello=self._ns.Hello(
                robot_id=self._cfg.robot_id, agent_version=AGENT_VERSION,
            ))
            while True:
                msg = outbox.get()
                if msg is _CLOSE:
                    return
                yield msg

        call = stub.CommandChannel(requests(), metadata=self._cfg.auth_metadata(self._cfg.gateway_api_key))

        # Stop promptly on shutdown: cancelling the call unblocks iteration below.
        # Scoped to this session so reconnects never pile up waiting threads.
        session_over = threading.Event()

        def _watch_stop() -> None:
            while not session_over.wait(timeout=0.5):
                if stop_event.is_set():
                    call.cancel()
                    return
        threading.Thread(target=_watch_stop, daemon=True, name="cmd-channel-stop").start()

        try:
            # The gateway sends headers once Hello is accepted; an auth or Hello
            # rejection terminates the call instead.
            call.initial_metadata()
            if not call.done():
                accepted = True
                self._connected.set()
                log.info("CommandChannel: connected to %s as %s", self._cfg.api_gateway_addr, self._cfg.robot_id)

            for cmd in call:
                # Judge lateness on the reading thread, at receipt — before any
                # queueing in the worker pool can add delay of our own.
                clock.observe(cmd.issued_at_ms)
                body = cmd.WhichOneof("body")
                if body == "tick":
                    continue
                late = clock.lateness_ms(cmd.issued_at_ms)
                log.info("CommandChannel: received %s (request_id=%s, late=%s ms)", body, cmd.request_id,
                         "?" if late is None else f"{late:.0f}")
                if self._handler.refuse_if_late(cmd, late, outbox.put):
                    continue
                pool.submit(self._handler.handle, cmd, outbox.put)
        except grpc.RpcError as exc:
            if not stop_event.is_set():
                level = log.info if accepted else log.warning
                level("CommandChannel: stream ended (%s %s)", exc.code(), exc.details())
        except Exception:
            log.exception("CommandChannel: unexpected error")
        finally:
            session_over.set()
            self._connected.clear()
            outbox.put(_CLOSE)
            pool.shutdown(wait=False)
            try:
                channel.close()
            except Exception:
                pass
        return accepted
