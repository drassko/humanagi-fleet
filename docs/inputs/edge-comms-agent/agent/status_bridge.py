"""
status_bridge.py — Nav stack ↔ API Gateway status translation.

The nav stream consumer and the gateway sender run in separate threads,
decoupled by an on-disk journal (StatusJournal). This ensures the consumer
never blocks on gateway failures, eliminating the receive-buffer accumulation
that caused fast-forward status replay on reconnect.

Consumer thread (caller of run()):
  - Receives every RobotStatus from the nav stack (1 Hz on loopback)
  - Content-aware coalescing: only journals a NavigationStatus when a
    significant field changes (state, node, battery, run, error).
  - Pose-only and timestamp-only ticks are absorbed here — they never
    enter the journal and never accumulate during a gateway outage.

Gateway sender thread (daemon):
  - Sends the journal oldest-first with its own exponential backoff,
    independent of the consumer; an entry is removed only once accepted.
  - Stamps each send with age_ms (how long the entry waited), so the gateway
    dates a replayed status by when it happened, not when it arrived.
  - If nothing is waiting for HEARTBEAT_S, re-sends the last known status so
    the API Gateway stays current (carries fresh pose).
  - When the gateway link comes up (first contact, or restored after an
    outage) it calls on_link_up — main.py uses that to start an upload scan
    rather than waiting for the fallback timer.

On gateway outage + reconnect:
  - The journal accumulates only meaningful transitions (not raw 1 Hz ticks),
    on disk, so missions run out of range — even across an agent restart or a
    reboot — reach the platform with their real start/end times and outcomes.
  - The gateway records old (replayed) statuses into run history only; it
    does not broadcast them to the console as live state.
"""
from __future__ import annotations

import logging
import random
import threading
import time
from typing import Any, Callable, Optional

import grpc

from agent.config import Config
from agent.nav_client import NavClient
from agent.status_journal import StatusJournal

log = logging.getLogger(__name__)

_HEARTBEAT_S = 5.0  # re-send last status if no significant change for this long
# Deadline per UpdateStatus: a call that hangs (black-holed link) must not stall
# the journal forever — it fails, backs off and is retried like any other error.
_SEND_TIMEOUT_S = 10.0


def _make_gateway_channel(cfg: Config, options=None) -> grpc.Channel:
    """Build the gRPC channel to the API Gateway.

    Mirrors upload_worker._make_channel: when TLS is enabled, verify the
    gateway's server cert against the shared CA (cfg.tls_ca_cert); otherwise
    fall back to an insecure channel for local/dev use. `options` are extra
    channel args (the CommandChannel adds keepalive + message-size limits).
    """
    if cfg.tls_enabled:
        if cfg.tls_ca_cert:
            with open(cfg.tls_ca_cert, "rb") as f:
                root_certs = f.read()
            creds = grpc.ssl_channel_credentials(root_certificates=root_certs)
        else:
            creds = grpc.ssl_channel_credentials()
        return grpc.secure_channel(cfg.api_gateway_addr, creds, options=options)
    return grpc.insecure_channel(cfg.api_gateway_addr, options=options)

# Proto enum values for nav stack (from robot_navigator.proto)
_TOP_IDLE          = 1  # TOP_STATE_IDLE
_TOP_MISSION       = 2  # TOP_STATE_MISSION
_TOP_ERROR         = 3  # TOP_STATE_CRITICAL_ERROR

_PHASE_NONE        = 0  # MISSION_PHASE_UNSPECIFIED
_PHASE_PREPARE     = 1  # MISSION_PHASE_PREPARE
_PHASE_RELOCATE    = 2  # MISSION_PHASE_RELOCATE
_PHASE_NAVIGATING  = 3  # MISSION_PHASE_NAVIGATING
_PHASE_MEASURING   = 4  # MISSION_PHASE_MEASURING
_PHASE_FINISH      = 5  # MISSION_PHASE_FINISH

_ERR_EMERGENCY     = 1  # ERROR_REASON_EMERGENCY_STOP


def _import_stubs():
    import navigation_service_pb2 as ns_pb2           # type: ignore[import]
    import navigation_service_pb2_grpc as ns_grpc     # type: ignore[import]
    return ns_pb2, ns_grpc


def _translate_state(nav_status) -> int:
    """
    Map (TopState, MissionPhase, ErrorReason) → platform State enum value.

    State enum values (navigation_service.proto):
        IDLE=0  PREPARING=1  RELOCALIZING=2  NAVIGATING=3
        MEASURING=4  FINISHING=5  ERROR=6  EMERGENCY_STOP=7
    """
    top   = nav_status.top_state
    phase = nav_status.mission_phase
    err   = nav_status.error_reason

    if top == _TOP_IDLE:
        return 0  # IDLE
    if top == _TOP_MISSION:
        if phase == _PHASE_PREPARE:    return 1  # PREPARING
        if phase == _PHASE_RELOCATE:   return 2  # RELOCALIZING
        if phase == _PHASE_NAVIGATING: return 3  # NAVIGATING
        if phase == _PHASE_MEASURING:  return 4  # MEASURING
        if phase == _PHASE_FINISH:     return 5  # FINISHING
        return 3  # default to NAVIGATING for unknown phase
    if top == _TOP_ERROR:
        if err == _ERR_EMERGENCY:      return 7  # EMERGENCY_STOP
        return 6  # ERROR
    return 0  # fallback: IDLE


STATE_NAMES = {
    0: "IDLE",
    1: "PREPARING",
    2: "RELOCALIZING",
    3: "NAVIGATING",
    4: "MEASURING",
    5: "FINISHING",
    6: "ERROR",
    7: "EMERGENCY_STOP",
}


def _build_navigation_status(nav_status, robot_id: str, ns_pb2: Any):
    """Build a NavigationStatus protobuf from the nav stack's RobotStatus."""
    state_int = _translate_state(nav_status)

    pose = None
    if nav_status.pose_valid and nav_status.HasField("current_pose"):
        p = nav_status.current_pose
        pose = ns_pb2.Pose(
            x=p.x, y=p.y, z=p.z,
            qx=p.q_x, qy=p.q_y, qz=p.q_z, qw=p.q_w,
        )

    return ns_pb2.NavigationStatus(
        robot_id=robot_id,
        state=state_int,
        state_description=STATE_NAMES.get(state_int, "UNKNOWN"),
        mission_id=nav_status.mission_id,
        # Optional on the nav stack's side: a build that predates the field sends
        # nothing, and the platform keeps the name it already knows. getattr keeps
        # this agent working against either generation of stub.
        mission_name=getattr(nav_status, "mission_name", ""),
        # Level-triggered terminal outcome. getattr keeps this working against a
        # nav build that predates the field, same as mission_name above.
        mission_result=getattr(nav_status, "mission_result", 0),
        run_id=nav_status.run_id,
        current_node=nav_status.current_node_id,
        target_node=nav_status.target_node_id,
        current_pose=pose,
        # The nav stack reports a *count* (mission_completed_nodes), never the
        # visited node ids. Synthesizing range(count) produced ids 0..n-1, which
        # MapPanel coloured "visited" — highlighting waypoints the robot may never
        # have gone near. An empty list is the honest value until the nav stack
        # sends real ids; the count still drives the progress readout.
        completed_nodes=[],
        remaining_path=[],
        timestamp=nav_status.timestamp_ms,
        error_message=nav_status.error_message,
        allowed_actions=list(nav_status.allowed_actions),
        battery_soc=nav_status.battery_soc,
        is_charging=nav_status.is_charging,
        battery_current_ma=nav_status.battery_current_ma,
        mission_completed_nodes=nav_status.mission_completed_nodes,
        mission_total_nodes=nav_status.mission_total_nodes,
    )


def _has_significant_change(prev: Any, curr: Any) -> bool:
    """
    Return True if curr differs from prev in a field that warrants a gateway update.

    Excluded from the key: timestamp, pose, remaining_path, allowed_actions,
    battery_current_ma. These either change continuously (pose) or are covered
    by the sender heartbeat for liveness.

    mission_result IS in the key: it is the run's terminal outcome, and a frame
    carrying only that change must never be coalesced away.
    """
    if prev is None:
        return True
    return (
        prev.state                   != curr.state                   or
        prev.run_id                  != curr.run_id                  or
        prev.current_node            != curr.current_node            or
        prev.target_node             != curr.target_node             or
        prev.mission_completed_nodes != curr.mission_completed_nodes or
        prev.battery_soc             != curr.battery_soc             or
        prev.is_charging             != curr.is_charging             or
        prev.mission_result          != curr.mission_result          or
        prev.error_message           != curr.error_message
    )


def _is_run_boundary(prev: Any, curr: Any) -> bool:
    """True when curr starts, ends or changes a run — never dropped from a full journal."""
    if prev is None:
        return True
    return (
        prev.state          != curr.state          or
        prev.run_id         != curr.run_id         or
        prev.mission_result != curr.mission_result or
        prev.error_message  != curr.error_message
    )


class StatusBridge:
    """
    Bridges the nav stack's status stream to the API Gateway.

    Must be run in a background thread via run(stop_event).
    """

    def __init__(
        self,
        nav_client: NavClient,
        cfg: Config,
        state_callback: Optional[Callable[[int], None]] = None,
        journal: Optional[StatusJournal] = None,
        on_link_up: Optional[Callable[[], None]] = None,
    ) -> None:
        self._nav = nav_client
        self._cfg = cfg
        self._lock = threading.Lock()
        self._last_status: Any = None  # most-recent NavigationStatus (every tick)
        self._last_queued: Any = None  # last status journaled (coalescing key)
        self._last_tick_at: float = 0.0  # monotonic time of the last tick, for liveness
        self._state_callback = state_callback
        self._on_link_up = on_link_up
        self._journal = journal if journal is not None else StatusJournal(cfg.status_journal_path)
        self._wake = threading.Event()  # set when an entry is journaled, or on shutdown

    def last_nav_state(self) -> tuple[Optional[int], float]:
        """Return (state, seconds since the last nav tick); state is None if never seen.

        Reads _last_status, which updates on *every* tick — unlike state_callback,
        which only fires on significant changes. That makes this a true liveness
        signal: a stale age means the stream is genuinely gone, not that the robot
        has simply been sitting still.
        """
        with self._lock:
            if self._last_status is None:
                return None, 0.0
            return self._last_status.state, time.monotonic() - self._last_tick_at

    def run(self, stop_event: threading.Event) -> None:
        """Main loop — runs until stop_event is set."""
        ns_pb2, ns_grpc = _import_stubs()

        sender = threading.Thread(
            target=self._sender_loop,
            args=(stop_event, ns_pb2, ns_grpc),
            daemon=True,
            name="status-bridge-sender",
        )
        sender.start()

        def _on_nav_status(nav_status_proto) -> None:
            ns = _build_navigation_status(nav_status_proto, self._cfg.robot_id, ns_pb2)

            with self._lock:
                self._last_status = ns
                self._last_tick_at = time.monotonic()
                if not _has_significant_change(self._last_queued, ns):
                    return  # pose/timestamp tick — absorbed, not journaled
                boundary = _is_run_boundary(self._last_queued, ns)
                self._last_queued = ns

            # graph_id rides on RobotStatus (EDGE_CHANGES_GRAPH.md §2.3) but has no
            # consumer yet, so it is deliberately *not* copied into NavigationStatus
            # — a proto field nothing reads is just drift. Logging it here makes the
            # value observable end to end. getattr keeps this agent working against a
            # nav build that predates the field, same as mission_name above.
            log.debug(
                "StatusBridge: state=%s run_id=%s graph_id=%s",
                ns.state_description, ns.run_id,
                getattr(nav_status_proto, "graph_id", "") or "-",
            )

            if self._state_callback is not None:
                try:
                    self._state_callback(ns.state)
                except Exception:
                    log.exception("StatusBridge: state_callback raised")

            try:
                self._journal.append(ns.SerializeToString(), boundary)
            except Exception:
                log.exception("StatusBridge: could not journal status update — dropped")
                return
            self._wake.set()

        log.info("StatusBridge started — subscribing to nav StatusStream on %s", self._cfg.nav_grpc_addr)
        self._nav.subscribe_status_stream(_on_nav_status, stop_event)

        self._wake.set()  # wake sender so it exits cleanly
        log.info("StatusBridge: nav stream ended, stopping sender")
        sender.join(timeout=5.0)
        if not sender.is_alive():  # a stuck sender may still be using the journal
            self._journal.close()
        log.info("StatusBridge stopped")

    def _sender_loop(self, stop_event: threading.Event, ns_pb2: Any, ns_grpc: Any) -> None:
        """Gateway sender thread — sends the journal oldest-first with its own backoff."""
        gw_channel = None
        gw_stub = None
        gw_backoff = 1.0
        gw_max_backoff = 60.0
        gw_link_up = False   # True once an UpdateStatus has actually been accepted
        gw_failures = 0      # consecutive failures in the current outage

        def _rebuild_channel() -> None:
            """Build the gateway channel and stub.

            grpc.secure_channel() is lazy: no TCP connect and no TLS handshake
            happen here, so this cannot know whether the gateway is reachable or
            whether the cert verifies. Liveness is only proven by a successful
            RPC — hence debug level and no claim of being connected.
            """
            nonlocal gw_channel, gw_stub
            try:
                if gw_channel:
                    gw_channel.close()
            except Exception:
                pass
            gw_channel = _make_gateway_channel(self._cfg)
            gw_stub = ns_grpc.NavigationServiceStub(gw_channel)
            log.debug(
                "StatusBridge: gateway channel built for %s (TLS=%s) — not yet connected",
                self._cfg.api_gateway_addr, self._cfg.tls_enabled,
            )

        _rebuild_channel()
        log.info(
            "StatusBridge: gateway sender started, target %s (TLS=%s)",
            self._cfg.api_gateway_addr, self._cfg.tls_enabled,
        )

        while not stop_event.is_set():
            # Pick what to send: the oldest journaled update, else (after
            # HEARTBEAT_S with nothing new) a heartbeat of the last known status.
            # Clearing before peeking means an append in between still wakes us.
            self._wake.clear()
            entry = self._journal.peek()
            if entry is not None:
                ns = ns_pb2.NavigationStatus.FromString(entry.payload)
                ns.age_ms = self._journal.age_ms(entry)
            else:
                if self._wake.wait(timeout=_HEARTBEAT_S):
                    continue  # something was journaled (or shutdown) — re-pick
                with self._lock:
                    last, tick_at = self._last_status, self._last_tick_at
                if last is None:
                    continue
                # A copy: age_ms must not leak into the shared last-status object.
                ns = ns_pb2.NavigationStatus()
                ns.CopyFrom(last)
                ns.age_ms = int(max(0.0, time.monotonic() - tick_at) * 1000)
                log.debug("StatusBridge: heartbeat (no significant change for %.0fs)", _HEARTBEAT_S)

            try:
                gw_stub.UpdateStatus(
                    ns,
                    metadata=self._cfg.auth_metadata(self._cfg.gateway_api_key),
                    timeout=_SEND_TIMEOUT_S,
                )
            except grpc.RpcError as exc:
                # The entry stays journaled; the next pass re-picks it (or an
                # older one), with a fresh age.
                gw_failures += 1
                # Surface the first failure of an outage, then roughly every
                # tenth retry (~10 min once backoff saturates). The rest stay
                # at debug so a long outage does not flood the journal.
                emit = log.warning if gw_failures == 1 or gw_failures % 10 == 0 else log.debug
                emit(
                    "StatusBridge: UpdateStatus to %s failed (%s %s) — attempt %d, retrying in %.1fs "
                    "(%d update(s) waiting)",
                    self._cfg.api_gateway_addr, exc.code(), exc.details(),
                    gw_failures, gw_backoff, self._journal.size(),
                )
                jitter = gw_backoff * 0.5 * (2 * random.random() - 1)
                stop_event.wait(timeout=max(0.1, gw_backoff + jitter))
                gw_backoff = min(gw_backoff * 2, gw_max_backoff)
                _rebuild_channel()
                continue
            except Exception:
                # Not a transport error — retrying the same entry would loop
                # forever on it, so drop it and move on.
                log.exception("StatusBridge: unexpected error pushing status — dropping it")
                if entry is not None:
                    self._journal.remove(entry.id)
                continue

            if entry is not None:
                self._journal.remove(entry.id)

            if not gw_link_up or gw_failures:
                if not gw_link_up:
                    log.info(
                        "StatusBridge: gateway link up — UpdateStatus accepted by %s",
                        self._cfg.api_gateway_addr,
                    )
                else:
                    log.info(
                        "StatusBridge: gateway link restored after %d failed attempt(s)",
                        gw_failures,
                    )
                waiting = self._journal.size()
                if waiting:
                    log.info("StatusBridge: replaying %d queued status update(s)", waiting)
                if self._on_link_up is not None:
                    try:
                        self._on_link_up()
                    except Exception:
                        log.exception("StatusBridge: on_link_up raised")
            gw_link_up = True
            gw_failures = 0
            gw_backoff = 1.0

        if gw_channel:
            try:
                gw_channel.close()
            except Exception:
                pass
